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
import type { DatabaseService } from "./database.service.js";
import { withReservedMessagingConnection } from "./messaging-provisioning.js";
import {
  messagingCredentialPayload,
  type SecretProvisioningService,
} from "./secret-provisioning.service.js";
import type { Principal } from "./types.js";

type Database = Pick<DatabaseService, "withTenant">;
type Writer = Pick<SecretProvisioningService, "storeMessagingCredential">;
type Stage = MessagingCredentialAddress & { id: string; fields: string[] };
type References = Readonly<Record<string, string>>;
const unavailable = () =>
  new ConflictException("Messaging credentials unavailable");
const fields = new Set([
  "primary",
  "signing",
  "refresh",
  "key",
  "token",
  "username",
  "password",
  "clientId",
  "clientSecret",
  "secret",
]);

function credentials(input: unknown) {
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

async function lockStage(
  client: PoolClient,
  args: unknown[],
  state: "WRITING" | "READY",
) {
  // Leave time for an ambiguous in-flight store to finish before cleanup,
  // even when the API loses its transaction and releases the lock early.
  const { rows } = await client.query<Stage>(
    `SELECT id,tenant_id,connection_id,provider,credential_ids,fields
       FROM messaging_credential_stages
      WHERE tenant_id=$1 AND owner_id=$2 AND connection_version=$3
        AND provider=$4 AND binding_sha256=$5 AND id=$6 AND state=$7
        AND expires_at>clock_timestamp() + CASE WHEN state='WRITING'
          THEN interval '1 minute' ELSE interval '0' END FOR UPDATE`,
    [...args, state],
  );
  const row = rows[0];
  if (!row) throw unavailable();
  const refs = messagingCredentialReferences(row);
  return Object.freeze(
    Object.fromEntries(row.fields.map((field, i) => [field, refs[i]])),
  );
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
  let inserted: string | undefined;
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      const result = await client.query<{ id: string }>(
        `INSERT INTO messaging_credential_stages
         (tenant_id,connection_id,connection_version,provider,binding_sha256,fields)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`,
        [
          actor.tenantId,
          current.connectionId,
          current.expectedVersion,
          current.provider,
          binding,
          [...values.keys()],
        ],
      );
      if (!result.rows[0]) throw unavailable();
      inserted = result.rows[0].id;
    },
  );

  if (!inserted) throw unavailable();
  const stageId = inserted;

  // A crash or a lost response leaves the entire committed WRITING set due
  // for cleanup. Keep its lock until all bounded requests have settled.
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current) => {
      const refs = await lockStage(
        client,
        [
          actor.tenantId,
          current.connectionId,
          current.expectedVersion,
          current.provider,
          binding,
          stageId,
        ],
        "WRITING",
      );
      const results = await Promise.allSettled(
        [...values].map(async ([key, value]) =>
          writer.storeMessagingCredential(refs[key], value),
        ),
      );
      if (results.some((result) => result.status === "rejected"))
        throw new ServiceUnavailableException(
          "Messaging credential storage unavailable",
        );
      await advance(client, stageId, "READY");
    },
  );
  return { stageId };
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
) {
  if (!isUUID(stageId, "4")) throw unavailable();
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding, current, catalog) => {
      const args = [
        actor.tenantId,
        current.connectionId,
        current.expectedVersion,
        current.provider,
        binding,
      ];
      const refs = await lockStage(client, [...args, stageId], "READY");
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
