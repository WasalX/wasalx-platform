import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isUUID } from "class-validator";
import { CompactEncrypt, compactDecrypt } from "jose";
import type { PoolClient } from "pg";
import { appendAuditEvent } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import type { MailboxOAuthTarget } from "./mailbox-oauth-attempts.js";
import {
  mailboxOAuthConfiguration,
  mailboxOAuthOpaque,
  type MailboxOAuthDependencies,
  type MailboxOAuthRefreshDependencies,
  type MailboxOAuthScope,
  type MailboxOAuthVersion as Version,
} from "./mailbox-oauth.js";
import { isNativeMailboxLookupId as nativeId } from "./mailbox-oauth-target.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can } from "./rbac.js";
import type { Principal } from "./types.js";
import type { WebhookSecretService } from "./webhook-secret.service.js";

type Grant = Parameters<MailboxOAuthDependencies["saveGrant"]>[1];
type Options = {
  database: Pick<DatabaseService, "withTenant">;
  secrets: Pick<WebhookSecretService, "resolveHmac">;
  requestId: string;
  principal?: Principal;
  /** Trusted snapshot from the verified attempt or the scheduled refresh job. */
  target: MailboxOAuthTarget;
  /** Fresh authorized native mailbox, team and active provider configuration. */
  resolveTarget: (mailboxId: string) => Promise<MailboxOAuthTarget | null>;
  /** Snapshot before reauthorization. Null only for a first connection. */
  replaces: Version | null;
  retentionDays: number;
};
type Access =
  | { status: "active"; accessToken: string; expiresAt: number }
  | { status: "refresh_required" | "refreshing" | "reauthorization_required" };
type Store = Pick<MailboxOAuthDependencies, "saveGrant"> &
  Pick<MailboxOAuthRefreshDependencies, "loadGrant" | "commitRefresh"> & {
    /** Verify a one-use service request bound to the native mailbox and protocol.
     * Reconstruct the target server-side. Expiry is UTC Unix milliseconds. */
    resolveAccess(
      verify: () => Promise<{ target: MailboxOAuthTarget; expiresAt: number }>,
    ): Promise<Access | null>;
    disconnect(scope: MailboxOAuthScope, expected: Version): Promise<boolean>;
  };

type Locked = {
  client: PoolClient;
  slot: [string, string, string];
  binding: Buffer;
  key: (version: Version, expires: number) => Buffer;
  audit: (event: string, version: Version) => Promise<void>;
};

// The provider exchange is bounded to 10s. Allow for secret and target I/O,
// then reject late commits and direct the operator to authorize again.
const claimExpiry = "updated_at + interval '1 minute'";
const liveClaim = `claim_digest IS NOT NULL AND ${claimExpiry} > clock_timestamp()`;
const unavailable = () => new Error("Mailbox grant is unavailable");
const validVersion = ({ grantId, generation }: Version) =>
  isUUID(grantId) && Number.isSafeInteger(generation) && generation > 0;

async function seal(
  locked: Locked,
  scope: MailboxOAuthScope,
  version: Version,
  grant: Grant,
) {
  const { accessToken, refreshToken, expiresAt } = grant;
  if (
    !mailboxOAuthOpaque(accessToken, 32768) ||
    !mailboxOAuthOpaque(refreshToken, 32768) ||
    !Number.isSafeInteger(expiresAt)
  )
    throw unavailable();
  return new CompactEncrypt(
    Buffer.from(JSON.stringify({ scope, accessToken, refreshToken })),
  )
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .encrypt(locked.key(version, expiresAt));
}

type Pair = Omit<Grant, "expiresAt"> & { scope: MailboxOAuthScope };
type Sealed = { sealed_grant: string; expires_at: Date };
async function unseal(
  key: Locked["key"],
  expected: Version,
  row: Sealed,
  scope: MailboxOAuthScope,
): Promise<Pair> {
  const { plaintext } = await compactDecrypt(
    row.sealed_grant,
    key(expected, row.expires_at.getTime()),
    {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
    },
  );
  const stored = JSON.parse(Buffer.from(plaintext).toString("utf8"));
  if (
    !isDeepStrictEqual(stored.scope, scope) ||
    !mailboxOAuthOpaque(stored.refreshToken, 32768) ||
    !mailboxOAuthOpaque(stored.accessToken, 32768)
  )
    throw unavailable();
  return stored;
}

/** One instance per broker call. A committed, single-use claim spans the HTTP
 * exchange without holding a database connection or replaying on crash. */
export function mailboxOAuthGrants(options: Options): Store {
  const { database, secrets, requestId, resolveTarget, retentionDays } =
    options;
  const principal = structuredClone(options.principal);
  const target = structuredClone(options.target);
  const replaces = structuredClone(options.replaces);
  const { tenantId, actorId: userId } = target.scope;
  const { instanceId, teamId, membershipRevision, configurationRevision } =
    target;
  const claim = randomBytes(32);
  const claimDigest = (binding: Buffer) =>
    createHmac("sha256", claim).update(binding).digest();

  async function authorized<T, F>(
    input: MailboxOAuthScope,
    interactive: boolean,
    stale: F,
    operation: (locked: Locked, scope: MailboxOAuthScope) => Promise<T>,
  ) {
    try {
      const { scope } = mailboxOAuthConfiguration(input);
      if (
        !isDeepStrictEqual(scope, target.scope) ||
        ![tenantId, instanceId, userId].every((id) => isUUID(id)) ||
        (interactive &&
          (!principal ||
            principal.tenantId !== tenantId ||
            principal.userId !== userId ||
            !can(principal.role, "settings:write") ||
            !can(principal.role, "ticket:write"))) ||
        !nativeId(scope.mailboxId) ||
        !nativeId(teamId) ||
        !Number.isSafeInteger(membershipRevision) ||
        !mailboxOAuthOpaque(configurationRevision, 255) ||
        !Number.isSafeInteger(retentionDays) ||
        retentionDays < 1 ||
        retentionDays > 3650
      )
        throw unavailable();

      async function lockActor(client: PoolClient) {
        const ids = [tenantId, userId, instanceId, membershipRevision];
        const { role, subject, email } = principal ?? {};
        const identity = [role, subject, email];
        const [actor] = (
          await client.query<{
            role: Principal["role"];
            membership_id: string;
            version: string;
            native_user_id: string;
          }>(
            `SELECT p.role,m.id AS membership_id,m.version,p.native_user_id FROM native_membership_projections p
           JOIN tenant_memberships m ON m.tenant_id=p.tenant_id AND m.user_id=p.user_id
           JOIN tenant_settings s ON s.tenant_id=p.tenant_id
           WHERE p.tenant_id=$1 AND p.user_id=$2 AND p.zammad_instance_id=$3
             AND p.revision=$4 AND p.revision=p.applied_revision AND p.sync_state='READY'
             AND p.member_state='ACTIVE' AND app.lock_current_operator_principal(p.user_id,p.oidc_subject,p.email,p.role)=p.role
             AND (NOT $5 OR (p.role=$6 AND p.oidc_subject=$7 AND p.email=$8))
             AND s.native_membership_sync_enabled AND app.lock_current_working_zammad_instance($3)
             AND app.lock_current_active_tenant_for_event_admission()
             AND (p.requested_native_user_id IS NULL OR p.requested_native_user_id=p.native_user_id)
           FOR SHARE OF p NOWAIT`,
            [...ids, interactive, ...identity],
          )
        ).rows;
        if (
          !actor ||
          !nativeId(actor.native_user_id) ||
          !can(actor.role, "settings:write") ||
          !can(actor.role, "ticket:write")
        )
          throw unavailable();

        if (interactive && principal)
          await requirePrivilegedAuthentication(
            client,
            principal,
            "changing customer email",
          );
        return actor;
      }
      const actor = await database.withTenant(tenantId, lockActor);
      const reference = `secret://tenants/${tenantId}/mailbox-oauth/grants`;
      const secret = await secrets.resolveHmac(reference, {
        kind: "exact",
        expectedReference: reference,
      });
      const root = Buffer.from(secret, "base64url");
      if (root.length !== 32 || root.toString("base64url") !== secret)
        throw unavailable();
      if (!isDeepStrictEqual(await resolveTarget(scope.mailboxId), target))
        return stale;

      return await database.withTenant(tenantId, async (client) => {
        if (!isDeepStrictEqual(actor, await lockActor(client)))
          throw unavailable();

        const derive = (purpose: string, ...data: unknown[]) =>
          createHmac("sha256", root)
            .update("mailbox-oauth/grant/v1/" + purpose)
            .update(JSON.stringify(data))
            .digest();
        const native = [
          instanceId,
          teamId,
          configurationRevision,
          membershipRevision,
        ];
        const binding = derive("binding", scope, native, actor);
        const locked: Locked = {
          client,
          slot: [tenantId, instanceId, scope.mailboxId],
          binding,
          key: ({ grantId, generation }, expires) =>
            derive("seal", binding, grantId, generation, expires),
          audit: (event, { grantId, generation }) =>
            appendAuditEvent(client, {
              tenantId,
              actorType: interactive ? "USER" : "SYSTEM",
              actorId: interactive ? userId : "mailbox-broker",
              action: `workspace_email.oauth_${event}`,
              targetType: "mailbox_grant",
              targetId: grantId,
              requestId,
              newValue: { provider: scope.provider, generation },
            }),
        };
        return operation(locked, scope);
      });
    } catch {
      throw unavailable();
    }
  }

  return {
    async saveGrant(input, grant) {
      if (replaces !== null && !validVersion(replaces)) throw unavailable();
      const saved = await authorized(
        input,
        true,
        false,
        async (locked, scope) => {
          const { client, slot, audit, binding } = locked;
          const version = { grantId: randomUUID(), generation: 1 };
          const sealed = await seal(locked, scope, version, grant);
          if (replaces) {
            const removed = await client.query(
              `DELETE FROM mailbox_oauth_grants WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3
             AND grant_id=$4 AND generation=$5`,
              [...slot, replaces.grantId, replaces.generation],
            );
            if (removed.rowCount !== 1) throw unavailable();
          }
          const expires = new Date(grant.expiresAt);
          const identity = [...slot, userId, version.grantId, binding];
          const inserted = await client.query(
            `INSERT INTO mailbox_oauth_grants
           (tenant_id,instance_id,mailbox_id,actor_id,grant_id,generation,binding_digest,sealed_grant,expires_at,retain_until)
           SELECT $1,$2,$3,$4,$5,1,$6,$7,$8,clock_timestamp()+make_interval(days=>$9)
           WHERE $8::timestamptz>clock_timestamp() AND $8::timestamptz<=clock_timestamp()+interval '1 day'`,
            [...identity, sealed, expires, retentionDays],
          );
          if (inserted.rowCount !== 1) throw unavailable();
          await audit("connected", version);
          return true;
        },
      );
      if (!saved) throw unavailable();
    },
    async loadGrant(input, expected) {
      if (!validVersion(expected)) return null;
      let deadline = 0;
      const result = await authorized(
        input,
        false,
        null,
        async (locked, scope) => {
          const { client, slot, binding, key, audit } = locked;
          const { grantId, generation } = expected;
          const values = [...slot, grantId, generation, binding];
          const [row] = (
            await client.query<Sealed>(
              `SELECT sealed_grant,expires_at FROM mailbox_oauth_grants
           WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3 AND grant_id=$4 AND generation=$5
           AND binding_digest=$6 AND sealed_grant IS NOT NULL AND retain_until>clock_timestamp()
           FOR UPDATE SKIP LOCKED`,
              values,
            )
          ).rows;
          if (!row) return null;
          const pair = await unseal(key, expected, row, scope);
          const { scope: original, refreshToken } = pair;
          // Erase before releasing the token. A lost response requires fresh authorization.
          const claimed = await client.query<{
            retain_until: Date;
            claim_until: Date;
          }>(
            `UPDATE mailbox_oauth_grants SET sealed_grant=NULL,expires_at=NULL,claim_digest=$7,updated_at=clock_timestamp()
           WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3 AND grant_id=$4 AND generation=$5
             AND binding_digest=$6 AND sealed_grant IS NOT NULL AND retain_until>clock_timestamp()
           RETURNING retain_until,${claimExpiry} AS claim_until`,
            [...values, claimDigest(binding)],
          );
          const [claim] = claimed.rows;
          if (!claim) return null;
          deadline = Math.min(+claim.retain_until, +claim.claim_until);
          await audit("refresh_claimed", expected);
          return { scope: original, grantId, generation, refreshToken };
        },
      );
      // Waiting on the tenant audit chain or COMMIT can exhaust either deadline.
      return Date.now() < deadline ? result : null;
    },
    async commitRefresh(input, expected, change) {
      if (!validVersion(expected)) return false;
      return authorized(input, false, false, async (locked, scope) => {
        const { client, slot, binding, audit } = locked;
        const { grantId, generation } = expected;
        const next = { grantId, generation: generation + 1 };
        if (
          change.status !== "refreshed" &&
          change.status !== "reauthorization_required"
        )
          throw unavailable();
        const grant = change.status === "refreshed" ? change.grant : null;
        const sealed = grant && (await seal(locked, scope, next, grant));
        const claimId = claimDigest(binding);
        const identity = [...slot, grantId, generation, binding, claimId];
        const expires = grant ? new Date(grant.expiresAt) : null;
        // A policy shortened during provider I/O must cap this write through COMMIT.
        const result = await client.query(
          `WITH policy AS (
             SELECT connection_operation_days FROM retention_policies WHERE tenant_id=$1 FOR SHARE NOWAIT
           )
           UPDATE mailbox_oauth_grants SET generation=generation+1,sealed_grant=$8,expires_at=$9,
             claim_digest=NULL,updated_at=clock_timestamp(),
             retain_until=clock_timestamp()+make_interval(days=>LEAST($10,policy.connection_operation_days))
           FROM policy
           WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3 AND grant_id=$4 AND generation=$5
             AND binding_digest=$6 AND claim_digest=$7 AND ${liveClaim} AND retain_until>clock_timestamp()
             AND ($9::timestamptz IS NULL OR ($9>clock_timestamp() AND $9<=clock_timestamp()+interval '1 day'))`,
          [...identity, sealed, expires, retentionDays],
        );
        if (result.rowCount !== 1) return false;
        await audit(change.status, next);
        return true;
      });
    },
    async resolveAccess(verify) {
      let service;
      try {
        service = await verify();
      } catch {
        throw unavailable();
      }
      if (
        !service ||
        !isDeepStrictEqual(service.target, target) ||
        !Number.isSafeInteger(service.expiresAt) ||
        service.expiresAt <= Date.now()
      )
        return null;
      let deadline = service.expiresAt;
      return authorized<Access | null, null>(
        target.scope,
        false,
        null,
        async (locked, scope) => {
          const { client, slot, binding, key, audit } = locked;
          const [row] = (
            await client.query<
              Sealed & Version & { pending: boolean; retain_until: Date }
            >(
              `SELECT sealed_grant,expires_at,retain_until,grant_id AS "grantId",generation,(${liveClaim}) AS pending
           FROM mailbox_oauth_grants WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3
           AND binding_digest=$4 AND retain_until>clock_timestamp() FOR SHARE`,
              [...slot, binding],
            )
          ).rows;
          if (!row) return null;
          deadline = Math.min(deadline, +row.retain_until);
          if (!row.sealed_grant)
            return {
              status: row.pending ? "refreshing" : "reauthorization_required",
            };
          const expiresAt = row.expires_at.getTime();
          if (expiresAt <= Date.now()) return { status: "refresh_required" };
          deadline = Math.min(deadline, expiresAt);
          const { accessToken } = await unseal(key, row, row, scope);
          await audit("accessed", row);
          return { status: "active", accessToken, expiresAt };
        },
      ).then((result) => (Date.now() < deadline ? result : null));
    },
    async disconnect(input, expected) {
      if (!validVersion(expected)) return false;
      return authorized(input, true, false, async (locked) => {
        const { client, slot, binding, audit } = locked;
        const result = await client.query(
          `DELETE FROM mailbox_oauth_grants WHERE tenant_id=$1 AND instance_id=$2 AND mailbox_id=$3
           AND grant_id=$4 AND generation=$5 AND binding_digest=$6`,
          [...slot, expected.grantId, expected.generation, binding],
        );
        if (result.rowCount !== 1) return false;
        await audit("disconnected", expected);
        return true;
      });
    },
  };
}
