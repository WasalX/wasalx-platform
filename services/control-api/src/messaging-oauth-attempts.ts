import { BadRequestException } from "@nestjs/common";
import {
  MessagingConnectionVersion,
  messagingProviderDescriptor,
  SlackIdentitySchema,
  SlackOAuthAttempt,
  SlackOAuthIssue,
  slackOAuthLifetimeMs,
} from "@wasalx/core/messaging-providers";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import {
  authorize,
  conflict,
  lockCatalog,
  requireSetupPermission,
  setupBinding,
} from "./messaging-setup.js";
import type { Principal } from "./types.js";

type Target = ReturnType<typeof MessagingConnectionVersion.parse>;
type Attempt = ReturnType<typeof SlackOAuthAttempt.parse>;
const slack = messagingProviderDescriptor({ provider: "slack" });

export async function lockMessagingOAuth(
  client: PoolClient,
  actor: Principal,
  requestId: string,
  target: Target,
  descriptor: ReturnType<typeof messagingProviderDescriptor>,
) {
  requireSetupPermission(actor);
  const { tenantId } = actor;
  const { connectionId, expectedVersion } = target;
  const membership = await authorize(client, actor, requestId);
  const catalog = await lockCatalog(client, tenantId, descriptor, false);
  const setup = (version: number) =>
    setupBinding(actor, membership, descriptor, catalog, connectionId, version);
  const reservationBinding = setup(expectedVersion - 1);
  // Reservation advances a stage exactly once without changing its binding.
  const locked = await client.query<{ active_revision_id: string | null }>(
    `SELECT active_revision_id FROM messaging_connections
      WHERE tenant_id=$1 AND id=$2 AND channel_type_id=$3 AND provider_adapter_id=$4
        AND version=$5 AND legacy_connection_id IS NULL AND (
          (state='PROVISIONING' AND version=2 AND provisioning_binding_sha256=$6
            AND secret_reference IS NULL AND provider_connection_id IS NULL AND active_revision_id IS NULL)
          OR (state IN ('WORKING','DEGRADED') AND active_revision_id IS NOT NULL
            AND secret_reference IS NOT NULL))
      FOR UPDATE`,
    [
      tenantId,
      connectionId,
      catalog.channel_id,
      catalog.adapter_id,
      expectedVersion,
      reservationBinding,
    ],
  );
  if (!locked.rows[0]) throw conflict();
  const revisionId = locked.rows[0].active_revision_id;
  if (revisionId === null) {
    // Use a new READ COMMITTED snapshot after waiting for child FK writers.
    const children = await client.query(
      `SELECT FROM messaging_connection_revisions WHERE tenant_id=$1 AND connection_id=$2
       UNION ALL
       SELECT FROM messaging_webhook_routes WHERE tenant_id=$1 AND connection_id=$2 LIMIT 1`,
      [tenantId, connectionId],
    );
    if (children.rowCount !== 0) throw conflict();
  }
  return {
    revisionId,
    reservationBinding,
    bindingHash: createHash("sha256")
      .update(JSON.stringify([setup(expectedVersion), revisionId]))
      .digest("hex"),
  };
}

async function lockSlack(
  client: PoolClient,
  actor: Principal,
  requestId: string,
  target: Target,
) {
  const { tenantId, userId: actorId } = actor;
  const { connectionId, expectedVersion } = target;
  const { revisionId, bindingHash } = await lockMessagingOAuth(
    client,
    actor,
    requestId,
    target,
    slack,
  );
  let previous: Attempt["previous"] = null;
  if (revisionId !== null) {
    const revision = await client.query<{ installation: unknown }>(
      `SELECT configuration->'installation' AS installation FROM messaging_connection_revisions
        WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND state='ACTIVE'
          AND capability_snapshot=$4 FOR SHARE`,
      [tenantId, connectionId, revisionId, slack.capabilities],
    );
    const parsed = SlackIdentitySchema.safeParse(
      revision.rows[0]?.installation,
    );
    if (!parsed.success) throw conflict();
    previous = Object.freeze(parsed.data);
  }
  return {
    context: Object.freeze({ tenantId, actorId, connectionId, previous }),
    binding: Object.freeze({
      tenantId,
      connectionId,
      connectionVersion: String(expectedVersion),
      revisionId,
    }),
    bindingHash,
  };
}

// Shared digest store. Call only after locking the authorized connection in
// this transaction. Preserve the original expiry and the spent replay fence.
export async function recordAttempt(
  client: PoolClient,
  actor: Principal,
  requestId: string,
  connectionId: string,
  bindingHash: string,
  stateHash: string,
  action:
    { expiresAt: number; sealedState?: string } | { callbackHash?: string },
) {
  const args = [
    actor.tenantId,
    connectionId,
    actor.userId,
    bindingHash,
    stateHash,
  ];
  let expiry: number;
  if ("expiresAt" in action) {
    const { expiresAt } = action;
    const inserted = await client.query(
      `INSERT INTO messaging_oauth_attempts
         (tenant_id,connection_id,actor_id,binding_hash,state_hash,expires_at,sealed_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [...args, new Date(expiresAt), action.sealedState ?? null],
    );
    if (inserted.rowCount !== 1) throw conflict();
    expiry = expiresAt;
  } else {
    const result = await client.query<{ expires_at: Date }>(
      `UPDATE messaging_oauth_attempts SET consumed=true,callback_hash=$6
       WHERE tenant_id=$1 AND connection_id=$2 AND actor_id=$3 AND binding_hash=$4 AND state_hash=$5
         AND NOT consumed AND expires_at>clock_timestamp()
       RETURNING expires_at`,
      [...args, action.callbackHash ?? null],
    );
    if (!result.rows[0]) return null;
    expiry = result.rows[0].expires_at.getTime();
  }
  await appendAudit(client, actor, {
    action: !("expiresAt" in action)
      ? "messaging.oauth.consumed"
      : "messaging.oauth.issued",
    targetType: "messaging_connection",
    targetId: connectionId,
    requestId,
  });
  return expiry;
}

/** Rebuild on each leg from the signed-in principal and connection selection.
 * Pass context to SlackOAuthV2 and use binding to fence post-exchange reservation.
 * No transaction spans the browser redirect or any Slack request. */
export async function bindSlackOAuthAttempts(
  db: Pick<DatabaseService, "withTenant">,
  principal: Principal,
  requestId: string,
  input: unknown,
) {
  requireSetupPermission(principal);
  const target = MessagingConnectionVersion.safeParse(input);
  if (!target.success) throw new BadRequestException("Invalid messaging setup");
  const actor = structuredClone(principal);
  const lock = (client: PoolClient) =>
    lockSlack(client, actor, requestId, target.data);
  const { context, binding, bindingHash } = await db.withTenant(
    actor.tenantId,
    lock,
  );

  async function persist({ stateHash, ...scope }: Attempt, expiresAt?: number) {
    if (!isDeepStrictEqual(scope, context)) throw conflict();
    return db.withTenant(actor.tenantId, async (client) => {
      const current = await lock(client);
      if (
        current.bindingHash !== bindingHash ||
        !isDeepStrictEqual(current.context, context)
      )
        throw conflict();
      return recordAttempt(
        client,
        actor,
        requestId,
        context.connectionId,
        bindingHash,
        stateHash,
        expiresAt === undefined ? {} : { expiresAt },
      );
    });
  }

  return {
    context,
    binding,
    async issue(input: Attempt & { expiresAt: number }): Promise<void> {
      const parsed = SlackOAuthIssue.safeParse(input);
      if (!parsed.success) throw conflict();
      const { expiresAt, ...attempt } = parsed.data;
      const now = Date.now();
      if (expiresAt <= now || expiresAt > now + slackOAuthLifetimeMs)
        throw conflict();
      await persist(attempt, expiresAt);
    },
    async consume(input: Attempt): Promise<number | null> {
      const parsed = SlackOAuthAttempt.safeParse(input);
      if (!parsed.success) return null;
      return persist(parsed.data);
    },
  };
}
