import {
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { isUUID } from "class-validator";
import type { PoolClient } from "pg";
import type { ReserveMessagingConnection } from "@wasalx/core/messaging-providers";
import {
  messagingCredentialReferences,
  type MessagingCredentialAddress,
} from "./connection-secret-reference.js";
import type { DatabaseService } from "./database.service.js";
import { withReservedMessagingConnection } from "./messaging-provisioning.js";
import {
  messagingCredentialPayload,
  type SecretProvisioningService,
} from "./secret-provisioning.service.js";
import type { Principal } from "./types.js";

type Database = Pick<DatabaseService, "withTenant">;
export type Writer = Pick<
  SecretProvisioningService,
  "storeMessagingCredential"
>;
type Stage = MessagingCredentialAddress & {
  fields: string[];
  write_before: Date;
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

export function credentials(input: unknown) {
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
          ),
        ] as const;
      }),
    );
  } catch {
    throw new BadRequestException("Invalid messaging credentials");
  }
}

function stageArgs(
  actor: Principal,
  {
    connectionId,
    expectedVersion,
    provider,
  }: ReturnType<typeof ReserveMessagingConnection.parse>,
  binding: string,
) {
  return [actor.tenantId, connectionId, expectedVersion, provider, binding];
}

export async function lockStage(
  client: PoolClient,
  args: unknown[],
  state: "WRITING" | "READY",
) {
  // The sidecar enforces this absolute deadline even if a paused writer
  // loses the lock. Leave one minute for clock skew before WRITING cleanup.
  const { rows } = await client.query<Stage>(
    `SELECT tenant_id,connection_id,provider,credential_ids,fields,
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
  const ids = Object.fromEntries(
    row.fields.map((field, i) => [field, row.credential_ids[i]]),
  );
  return { refs, ids, writeBefore: row.write_before.toISOString() };
}

export async function reserveCredentialStage(
  client: PoolClient,
  args: unknown[],
  values: ReturnType<typeof credentials>,
) {
  const result = await client.query<{ id: string }>(
    `INSERT INTO messaging_credential_stages
         (tenant_id,connection_id,connection_version,provider,binding_sha256,fields)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
    [...args, [...values.keys()]],
  );
  if (!result.rows[0]) throw unavailable();
  return result.rows[0].id;
}

export async function writeCredentialStage(
  client: PoolClient,
  args: unknown[],
  stageId: string,
  values: ReturnType<typeof credentials>,
  writer: Writer,
  excluded: string[] = [],
) {
  const { refs, ids, writeBefore } = await lockStage(
    client,
    [...args, stageId],
    "WRITING",
  );
  if (
    Object.keys(ids).length !== values.size ||
    [...values.keys()].some(
      (key) => !isUUID(ids[key], "4") || excluded.includes(ids[key]),
    )
  )
    throw unavailable();
  const results = await Promise.allSettled(
    [...values].map(async ([key, value]) =>
      writer.storeMessagingCredential(refs[key], value, writeBefore),
    ),
  );
  if (results.some((result) => result.status === "rejected"))
    throw new ServiceUnavailableException(
      "Messaging credential storage unavailable",
    );
  await advance(client, stageId, "READY");
  return ids;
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
  const values = credentials(input);
  let inserted: { stageId: string; version: number } | undefined;
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      const stageId = await reserveCredentialStage(
        client,
        stageArgs(actor, current, binding),
        values,
      );
      inserted = {
        stageId,
        version: current.expectedVersion,
      };
    },
  );

  if (!inserted) throw unavailable();
  const { stageId } = inserted;

  // A crash or a lost response leaves the entire committed WRITING set due
  // for cleanup. Keep its lock until all bounded requests have settled.
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      await writeCredentialStage(
        client,
        stageArgs(actor, current, binding),
        stageId,
        values,
        writer,
      );
    },
  );
  return inserted;
}

export async function advance(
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
) {
  if (!isUUID(stageId, "4")) throw unavailable();
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current, catalog) => {
      const args = stageArgs(actor, current, binding);
      const { refs } = await lockStage(client, [...args, stageId], "READY");
      await activate(client, refs);
      const active = await client.query(
        `SELECT c.id FROM messaging_connections c
         JOIN messaging_connection_revisions r
           ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
         JOIN messaging_provider_adapters a
           ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=c.channel_type_id
        WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3::bigint+1 AND a.provider_key=$4
          AND c.state='WORKING' AND c.secret_reference=$5 AND r.state='ACTIVE'
          AND c.legacy_connection_id IS NULL AND c.provider_adapter_id=$6 AND c.channel_type_id=$7
          AND a.state='ACTIVE' AND a.version=$8`,
        [
          ...args.slice(0, 4),
          refs.primary,
          catalog.adapter_id,
          catalog.channel_id,
          catalog.adapter_version,
        ],
      );
      if (active.rowCount !== 1) throw unavailable();
      await advance(client, stageId, "BOUND");
    },
  );
}
