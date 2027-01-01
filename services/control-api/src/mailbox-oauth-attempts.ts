import { createHmac } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { CompactEncrypt, compactDecrypt } from "jose";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import type {
  MailboxOAuthDependencies,
  MailboxOAuthScope,
  MailboxOAuthState,
} from "./mailbox-oauth.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can } from "./rbac.js";
import type { Principal } from "./types.js";
import type { WebhookSecretService } from "./webhook-secret.service.js";

export type MailboxOAuthTarget = Readonly<{
  scope: MailboxOAuthScope;
  instanceId: string;
  teamId: string;
  configurationRevision: string;
  membershipRevision: number;
}>;

type Options = {
  principal: Principal;
  requestId: string;
  database: Pick<DatabaseService, "withTenant">;
  secrets: Pick<WebhookSecretService, "resolveHmac">;
  /** Fresh server-authorized native mailbox, team and provider configuration on each leg. */
  resolveTarget: (mailboxId: string) => Promise<MailboxOAuthTarget | null>;
};

type Actor = {
  instance_id: string;
  native_user_id: string;
  revision: string;
  membership_id: string;
  version: string;
};

const opaque = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/u.test(value);
const nativeId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9][0-9]{0,15}$/u.test(value);
const unavailable = () => new Error("Mailbox authorization is unavailable");

async function currentActor(client: PoolClient, principal: Principal) {
  const { userId, subject, email, role, tenantId } = principal;
  const [current] = (
    await client.query<{ current_role: string }>(
      "SELECT app.lock_current_operator_principal($1,$2,$3,$4) AS current_role",
      [userId, subject, email, role],
    )
  ).rows;
  if (current?.current_role !== role) return null;
  await requirePrivilegedAuthentication(
    client,
    principal,
    "changing customer email",
  );
  const [actor] = (
    await client.query<Actor>(
      `
    SELECT p.zammad_instance_id AS instance_id,p.native_user_id,p.revision,m.id AS membership_id,m.version
    FROM native_membership_projections p
    JOIN tenant_settings s ON s.tenant_id=p.tenant_id
    JOIN tenant_memberships m ON m.tenant_id=p.tenant_id AND m.user_id=p.user_id
    WHERE p.tenant_id=$1 AND p.user_id=$2 AND p.oidc_subject=$3 AND p.email=$4
      AND p.role=$5 AND p.member_state='ACTIVE' AND s.native_membership_sync_enabled
      AND p.sync_state='READY' AND p.revision=p.applied_revision
      AND (p.requested_native_user_id IS NULL OR p.requested_native_user_id=p.native_user_id)
    FOR SHARE OF p NOWAIT`,
      [tenantId, userId, subject, email, role],
    )
  ).rows;
  if (!actor || !nativeId(actor.native_user_id)) return null;
  const [status] = (
    await client.query<{ working: boolean }>(
      `SELECT app.lock_current_working_zammad_instance($1)
       AND app.lock_current_active_tenant_for_event_admission() AS working`,
      [actor.instance_id],
    )
  ).rows;
  return status?.working === true ? actor : null;
}

function matches(
  target: MailboxOAuthTarget | null,
  scope: MailboxOAuthScope,
  actor: Actor,
): target is MailboxOAuthTarget {
  return (
    !!target &&
    isDeepStrictEqual(target.scope, scope) &&
    target.instanceId === actor.instance_id &&
    nativeId(target.teamId) &&
    Number.isSafeInteger(target.membershipRevision) &&
    target.membershipRevision === Number(actor.revision) &&
    typeof target.configurationRevision === "string" &&
    /^[!-~]{1,255}$/u.test(target.configurationRevision)
  );
}

async function attemptRoot(secrets: Options["secrets"], tenantId: string) {
  const reference = `secret://tenants/${tenantId}/mailbox-oauth/attempts`;
  const secret = await secrets.resolveHmac(reference, {
    kind: "exact",
    expectedReference: reference,
  });
  const root = Buffer.from(secret, "base64url");
  if (root.length !== 32 || root.toString("base64url") !== secret)
    throw unavailable();
  return root;
}

// A cookie copied to another browser session or a different state cannot be opened.
export async function mailboxRedirectKey(
  secrets: Options["secrets"],
  principal: Principal,
  provider: MailboxOAuthScope["provider"],
  state: string,
) {
  const { tenantId, userId, sessionId } = principal;
  if (!sessionId) throw unavailable();
  return createHmac("sha256", await attemptRoot(secrets, tenantId))
    .update("mailbox-oauth/redirect/v1")
    .update(JSON.stringify([tenantId, userId, sessionId, provider, state]))
    .digest();
}

function protection(
  root: Buffer,
  actor: Actor,
  target: MailboxOAuthTarget,
  stateDigest: string,
) {
  const { scope } = target;
  // A different state produces a different MAC even for the same mailbox.
  const binding = createHmac("sha256", root)
    .update(
      JSON.stringify([
        "mailbox-oauth/v1",
        stateDigest,
        scope.tenantId,
        scope.actorId,
        actor.membership_id,
        actor.version,
        actor.native_user_id,
        target.membershipRevision,
        target.instanceId,
        target.teamId,
        scope.mailboxId,
        target.configurationRevision,
        scope.provider,
        scope.redirectUri,
        scope.clientId,
        scope.directoryId,
        scope.accountId,
        scope.mailboxAddress,
      ]),
    )
    .digest();
  const key = (issued: number, expires: number) =>
    createHmac("sha256", root)
      .update("mailbox-oauth/seal/v1")
      .update(binding)
      .update(JSON.stringify([issued, expires]))
      .digest();
  return { binding, key };
}

type Stored = { sealed_state: string; issued_at: Date; expires_at: Date };

export function mailboxOAuthAttempts(
  options: Options,
): Pick<MailboxOAuthDependencies, "issue" | "consume"> {
  const { principal, database, requestId, secrets, resolveTarget } = options;
  const { tenantId, userId, role } = principal;
  async function attempt(
    scope: MailboxOAuthScope,
    digest: string,
    issue?: MailboxOAuthState,
  ) {
    if (
      !can(role, "ticket:write") ||
      !can(role, "settings:write") ||
      scope.tenantId !== tenantId ||
      scope.actorId !== userId ||
      (scope.provider !== "google_workspace" &&
        scope.provider !== "microsoft_365") ||
      !nativeId(scope.mailboxId) ||
      !opaque(digest)
    )
      return null;
    // Do not hold database locks over native workspace or secret manager I/O.
    const actor = await database.withTenant(tenantId, (client) =>
      currentActor(client, principal),
    );
    if (!actor) return null;
    const target = await resolveTarget(scope.mailboxId);
    if (!matches(target, scope, actor)) return null;
    const root = await attemptRoot(secrets, tenantId);
    const { binding, key } = protection(root, actor, target, digest);
    const values = [tenantId, userId, target.instanceId, digest, binding];
    const sealed =
      issue &&
      (await new CompactEncrypt(Buffer.from(issue.verifier + issue.nonce))
        .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
        .encrypt(key(issue.issuedAt, issue.expiresAt)));

    return database.withTenant(tenantId, async (client) => {
      if (!isDeepStrictEqual(await currentActor(client, principal), actor))
        return null;
      let result: MailboxOAuthState;
      if (issue) {
        await client.query(
          `INSERT INTO mailbox_oauth_attempts
          (tenant_id,actor_id,instance_id,state_digest,binding_digest,issued_at,expires_at,sealed_state)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            ...values,
            new Date(issue.issuedAt),
            new Date(issue.expiresAt),
            sealed,
          ],
        );
        result = issue;
      } else {
        const [row] = (
          await client.query<Stored>(
            `SELECT sealed_state,issued_at,expires_at FROM mailbox_oauth_attempts
          WHERE tenant_id=$1 AND actor_id=$2 AND instance_id=$3 AND state_digest=$4 AND binding_digest=$5
            AND sealed_state IS NOT NULL AND issued_at<=clock_timestamp() AND expires_at>clock_timestamp()
          FOR UPDATE`,
            values,
          )
        ).rows;
        if (!row) return null;
        const issuedAt = row.issued_at.getTime(),
          expiresAt = row.expires_at.getTime();
        const { plaintext } = await compactDecrypt(
          row.sealed_state,
          key(issuedAt, expiresAt),
          {
            keyManagementAlgorithms: ["dir"],
            contentEncryptionAlgorithms: ["A256GCM"],
          },
        );
        const pair = Buffer.from(plaintext).toString("utf8");
        const verifier = pair.slice(0, 43),
          nonce = pair.slice(43);
        if (!opaque(verifier) || !opaque(nonce)) throw unavailable();
        // Recheck the deadline after lock contention and before releasing any material.
        const consumed = await client.query(
          `UPDATE mailbox_oauth_attempts SET sealed_state=NULL
          WHERE tenant_id=$1 AND state_digest=$2 AND sealed_state IS NOT NULL AND expires_at>clock_timestamp()`,
          [tenantId, digest],
        );
        if (consumed.rowCount !== 1) return null;
        result = {
          scope,
          stateDigest: digest,
          issuedAt,
          expiresAt,
          verifier,
          nonce,
        };
      }
      await appendAudit(client, principal, {
        action: issue
          ? "workspace_email.oauth_issued"
          : "workspace_email.oauth_consumed",
        targetType: "zammad_instance",
        targetId: actor.instance_id,
        requestId,
        newValue: { provider: scope.provider },
      });
      return result;
    });
  }
  return {
    async issue(state) {
      try {
        if (
          !opaque(state.verifier) ||
          !opaque(state.nonce) ||
          !Number.isSafeInteger(state.issuedAt) ||
          !Number.isSafeInteger(state.expiresAt) ||
          !(await attempt(state.scope, state.stateDigest, state))
        )
          throw unavailable();
      } catch {
        throw unavailable();
      }
    },
    async consume(scope, digest) {
      try {
        return await attempt(scope, digest);
      } catch {
        // Treat sidecar, authorization, integrity and commit failures as unusable state.
        return null;
      }
    },
  };
}
