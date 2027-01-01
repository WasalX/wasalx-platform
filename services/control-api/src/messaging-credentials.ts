import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import type { PoolClient } from "pg";
import {
  messagingCredentialReferences,
  type MessagingCredentialAddress,
} from "./connection-secret-reference.js";
import { confirmMessagingProviderIdentity } from "./messaging-provider-identity.js";
import type { DatabaseService } from "./database.service.js";
import {
  assertActiveMessagingRouteProof,
  claimRouteProof,
  dispatchTelegramRegistration,
  lockPendingTelegramClaim,
  type TelegramRegistration,
  type TelegramRegistrationBinding,
  releaseRouteClaim,
  requiresRouteProof,
  stageArgs,
} from "./messaging-route-preissuance.js";
import { withReservedMessagingConnection } from "./messaging-provisioning.js";
import {
  messagingCredentialPayload,
  type SecretProvisioningService,
} from "./secret-provisioning.service.js";
import type { Principal } from "./types.js";
import { sha256Hex } from "./webhook-security.js";

type Database = Pick<DatabaseService, "withTenant">;
type Writer = Pick<SecretProvisioningService, "storeMessagingCredential">;
type Stage = MessagingCredentialAddress & {
  fields: string[];
  write_before: Date;
  route_token_sha256: string | null;
  route_id: string | null;
};
type References = Readonly<Record<string, string>>;
const unavailable = () =>
  new ConflictException("Messaging credentials unavailable");
const fields = new Set([
  "primary",
  "signing",
  "webhook",
  "refresh",
  "key",
  "token",
  "username",
  "password",
  "clientId",
  "clientSecret",
  "secret",
]);

export function messagingCredentialSet(
  input: unknown,
  provider: string,
  claim?: object,
) {
  try {
    if (
      !input ||
      typeof input !== "object" ||
      Object.getPrototypeOf(input) !== Object.prototype ||
      !Object.hasOwn(input, "primary")
    )
      throw unavailable();
    return new Map(
      Reflect.ownKeys(input).map((key) => {
        if (typeof key !== "string" || !fields.has(key)) throw unavailable();
        return [
          key,
          messagingCredentialPayload(
            Object.getOwnPropertyDescriptor(input, key)?.value,
            provider,
            key,
            claim,
          ),
        ] as const;
      }),
    );
  } catch {
    throw new BadRequestException("Invalid messaging credentials");
  }
}

async function lockStage(
  client: PoolClient,
  args: unknown[],
  state: "WRITING" | "READY",
) {
  // The sidecar enforces this absolute deadline even if a paused writer
  // loses the lock. Leave one minute for clock skew before WRITING cleanup.
  const { rows } = await client.query<Stage>(
    `SELECT tenant_id,connection_id,provider,credential_ids,fields,route_token_sha256,route_id,
              expires_at - interval '1 minute' AS write_before
       FROM messaging_credential_stages
      WHERE tenant_id=$1 AND owner_id=$2 AND connection_version=$3
        AND provider=$4 AND binding_sha256=$5 AND id=$6 AND state=$7
        AND expires_at>clock_timestamp() FOR UPDATE`,
    [...args, state],
  );
  const row = rows[0];
  if (
    !row ||
    (requiresRouteProof(row.provider) ||
      (row.provider === "telegram" && state === "READY")) !==
      Boolean(row.route_token_sha256) ||
    Boolean(row.route_token_sha256) !== Boolean(row.route_id) ||
    !row.fields.includes("primary") ||
    row.fields.some((key) => !fields.has(key)) ||
    new Set(row.fields).size !== row.fields.length ||
    new Set(row.credential_ids).size !== row.fields.length
  )
    throw unavailable();
  const paths = messagingCredentialReferences(row);
  const refs = Object.freeze(
    Object.fromEntries(row.fields.map((field, i) => [field, paths[i]])),
  );
  return {
    refs,
    writeBefore: row.write_before.toISOString(),
    routeId: row.route_id,
    routeTokenHash: row.route_token_sha256,
  };
}

/** Internal only. Supply verified provider material after reserveMessagingConnection.
 * No caller-supplied path is stored, and only a receipt leaves this function. */
export async function stageMessagingCredentials(
  db: Database,
  writer: Writer,
  actor: Principal,
  requestId: string,
  reservation: unknown,
  input: unknown,
) {
  let inserted:
    | {
        stageId: string;
        version: number;
        values: ReturnType<typeof messagingCredentialSet>;
        claim?: object;
      }
    | undefined;
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      const args = stageArgs(actor, current, binding);
      let claim;
      if (requiresRouteProof(current.provider)) {
        const primary = Object.getOwnPropertyDescriptor(
          input ?? {},
          "primary",
        )?.value;
        const token = Object.getOwnPropertyDescriptor(
          primary ?? {},
          "routeToken",
        )?.value;
        claim = await claimRouteProof(client, args, token);
        if (!claim) throw unavailable();
      }
      // The parser checks the exact claimed token again when taking its
      // immutable snapshot, including after a caller mutates pending input.
      const values = messagingCredentialSet(input, current.provider, claim);
      const stageId =
        claim?.id ??
        (
          await client.query<{ id: string }>(
            `INSERT INTO messaging_credential_stages
               (tenant_id,connection_id,connection_version,provider,binding_sha256,fields)
             VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
            [...args, [...values.keys()]],
          )
        ).rows[0]?.id;
      if (!stageId) throw unavailable();
      inserted = { stageId, version: current.expectedVersion, values, claim };
    },
  );

  if (!inserted) throw unavailable();
  const { stageId, version, values, claim } = inserted;

  // A crash or a lost response leaves the entire committed WRITING set due
  // for cleanup. Keep its lock until all bounded requests have settled.
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      if (current.expectedVersion !== version) throw unavailable();
      const { refs, writeBefore, routeTokenHash } = await lockStage(
        client,
        [...stageArgs(actor, current, binding), stageId],
        "WRITING",
      );
      if (
        routeTokenHash &&
        routeTokenHash !== (await sha256Hex(values.get("primary")!.routeToken))
      )
        throw unavailable();
      const results = await Promise.allSettled(
        [...values].map(async ([key, value]) =>
          writer.storeMessagingCredential(refs[key], value, writeBefore, claim),
        ),
      );
      if (claim) releaseRouteClaim(claim);
      if (results.some((result) => result.status === "rejected"))
        throw new ServiceUnavailableException(
          "Messaging credential storage unavailable",
        );
      await advance(client, stageId, "READY");
    },
  );
  return { stageId, version };
}

async function advance(
  client: PoolClient,
  id: string,
  state: "READY" | "BOUND",
) {
  const result = await client.query(
    `UPDATE messaging_credential_stages SET state=$2
      WHERE id=$1 AND expires_at>clock_timestamp()`,
    [id, state],
  );
  if (result.rowCount !== 1) throw unavailable();
}

/** Later lifecycle code must persist activation using only this transaction.
 * No external calls. A failed or incomplete callback rolls back adoption. */
export async function adoptMessagingCredentials(
  db: Database,
  actor: Principal,
  requestId: string,
  reservation: unknown,
  stageId: string,
  activate: (client: PoolClient, refs: References) => Promise<void>,
  expectedRouteTokenHash?: string,
) {
  return adopt(
    db,
    actor,
    requestId,
    reservation,
    stageId,
    activate,
    expectedRouteTokenHash,
  );
}

async function adopt(
  db: Database,
  actor: Principal,
  requestId: string,
  reservation: unknown,
  stageId: string,
  activate: (client: PoolClient, refs: References) => Promise<void>,
  expectedRouteTokenHash?: string,
  telegram?: Awaited<ReturnType<typeof dispatchTelegramRegistration>>,
) {
  if (!isUUID(stageId, "4")) throw unavailable();
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current, catalog) => {
      const args = stageArgs(actor, current, binding);
      const { refs, routeId, routeTokenHash } = await lockStage(
        client,
        [...args, stageId],
        "READY",
      );
      if (
        (routeTokenHash ?? undefined) !== expectedRouteTokenHash ||
        (current.provider === "telegram") !== Boolean(telegram) ||
        (telegram &&
          (telegram.routeId !== routeId ||
            telegram.secretReference !== refs.primary))
      )
        throw unavailable();
      await activate(client, refs);
      const active = await client.query<{
        revision_id: string;
        version: string;
        channel_key: string;
      }>(
        `SELECT r.id AS revision_id,c.version::text,t.channel_key FROM messaging_connections c
         JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
         JOIN messaging_connection_revisions r
           ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
         JOIN messaging_provider_adapters a
           ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=c.channel_type_id
        WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3::bigint+1 AND a.provider_key=$4
          AND c.state='WORKING' AND c.secret_reference=$5 AND r.state='ACTIVE'
          AND c.legacy_connection_id IS NULL AND c.provider_adapter_id=$6 AND c.channel_type_id=$7
          AND a.state='ACTIVE' AND a.version=$8 AND t.state='ACTIVE' AND t.version=$9`,
        [
          ...args.slice(0, 4),
          refs.primary,
          catalog.adapter_id,
          catalog.channel_id,
          catalog.adapter_version,
          catalog.channel_version,
        ],
      );
      if (active.rowCount !== 1) throw unavailable();
      await advance(client, stageId, "BOUND");
      if (routeTokenHash) {
        const { revision_id, version, channel_key } = active.rows[0]!;
        // Only the persisted proof can supply the route identity and digest.
        // A competing or revoked route left by the callback aborts adoption.
        const issued = await client.query(
          `INSERT INTO messaging_webhook_routes
             (id,tenant_id,connection_id,revision_id,connection_version,provider_key,channel_key,provider_path,route_token_hash)
           SELECT s.route_id,s.tenant_id,s.owner_id,$3,s.connection_version+1,s.provider,$4,s.provider,s.route_token_sha256
             FROM messaging_credential_stages s
            WHERE s.tenant_id=$1 AND s.id=$2 AND s.state='BOUND'
              AND NOT EXISTS (SELECT FROM messaging_webhook_routes w
                               WHERE w.tenant_id=s.tenant_id AND w.connection_id=s.owner_id)
           ON CONFLICT DO NOTHING`,
          [actor.tenantId, stageId, revision_id, channel_key],
        );
        if (issued.rowCount !== 1) throw unavailable();
        await assertActiveMessagingRouteProof(client, {
          tenantId: actor.tenantId,
          connectionId: current.connectionId,
          provider: current.provider,
          connectionVersion: version,
          revisionId: revision_id,
          channelType: channel_key,
          stageId,
          routeTokenHash,
        });
      }
    },
  );
}

/** Internal first registration only. The trusted adapter verifies the staged
 * bot and remote URL, then acknowledges exactly one successful setWebhook. */
export async function registerTelegramWebhook(
  db: Database,
  principal: Principal,
  requestId: string,
  binding: TelegramRegistrationBinding,
  zammadHandoff: Readonly<{ groupId: string }> | undefined,
  register: (claim: TelegramRegistration) => Promise<{ registered: true }>,
) {
  const actor = Object.freeze({
    ...principal,
    authenticationMethods: principal.authenticationMethods?.slice(),
  });
  const groupId = zammadHandoff?.groupId;
  if (
    zammadHandoff !== undefined &&
    (typeof groupId !== "string" ||
      !/^[1-9]\d{0,9}$/u.test(groupId) ||
      Reflect.ownKeys(zammadHandoff).length !== 1 ||
      Object.getOwnPropertyDescriptor(zammadHandoff, "groupId")?.value !==
        groupId)
  )
    throw unavailable();
  const proof = await dispatchTelegramRegistration(
    db,
    actor,
    requestId,
    binding,
    register,
  );
  const { scope, reservation, routeTokenHash } = proof;
  const { stageId, claimId, tenantId, connectionId, botId, version } = scope;
  const configuration = {
    stageId,
    installation: { botId },
    ...(groupId && { zammadHandoff: { groupId } }),
  };
  await adopt(
    db,
    actor,
    requestId,
    reservation,
    stageId,
    async (client, refs) => {
      const { owner, identity, intent } = await lockPendingTelegramClaim(
        client,
        scope,
      );
      const confirmed = await confirmMessagingProviderIdentity(
        client,
        owner,
        identity,
        intent,
        claimId,
      );
      if (confirmed.status !== "CONFIRMED" || confirmed.claimId !== claimId)
        throw unavailable();
      // Copy only the already locked catalog snapshot and verified bot ID.
      const activated = await client.query(
        `WITH revision AS (
         INSERT INTO messaging_connection_revisions
           (tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,created_by,activated_at)
         SELECT c.tenant_id,c.id,1,'ACTIVE',$3,a.capability_snapshot,$4,clock_timestamp()
           FROM messaging_connections c
           JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
          WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$5 AND a.provider_key='telegram'
         RETURNING id
       )
       UPDATE messaging_connections SET active_revision_id=revision.id,version=version+1,
              provider_connection_id=$6,secret_reference=$7,state='WORKING',updated_at=clock_timestamp()
         FROM revision WHERE tenant_id=$1 AND messaging_connections.id=$2 AND version=$5`,
        [
          tenantId,
          connectionId,
          configuration,
          actor.userId,
          version,
          botId,
          refs.primary,
        ],
      );
      if (activated.rowCount !== 1) throw unavailable();
    },
    routeTokenHash,
    proof,
  );
}
