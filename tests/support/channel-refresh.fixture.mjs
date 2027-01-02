import { randomUUID } from "node:crypto";

export function refreshFixture(principal, connectionId, now) {
  const { tenantId, userId: actorId } = principal;
  const provider = "tiktok",
    registrationDigest = "b".repeat(64);
  const target = { tenantId, actorId, connectionId, provider };
  const scope = {
    ...target,
    revisionId: randomUUID(),
    version: 3,
    registrationDigest,
  };
  const registration = {
    provider,
    authorizationUrl: "https://www.tiktok.com/v2/auth/authorize",
    redirectUri: "https://example.invalid/callback/",
  };
  const oauth = {
    registrationDigest,
    registrationVersion: 2,
    approvalId: randomUUID(),
    provider,
    primaryId: randomUUID(),
    refreshId: randomUUID(),
    expiresAtMs: now - 1,
    refreshTokenExpiresAtMs: now + 500000,
    appId: "1234",
    businessId: randomUUID(),
    hasAdvancedAccess: true,
    scope:
      "message.list.manage,message.list.read,message.list.send,user.account.type",
  };
  const evidence = {
    scope,
    registration,
    oauth,
    consentVerified: true,
    eligible: true,
    validFromMs: now - 10000,
    expiresAtMs: now + 400000,
  };
  const account = {
    ...target,
    ...registration,
    revisionId: oauth.primaryId,
    appId: oauth.appId,
    businessId: oauth.businessId,
  };
  const grant = {
    scope: oauth.scope,
    hasAdvancedAccess: true,
    accessToken: "synthetic-access",
    refreshToken: "synthetic-next",
    expiresAtMs: now + 200000,
    refreshTokenExpiresAtMs: now + 600000,
  };
  const reference = (id) =>
    `secret://${tenantId}/connections/${connectionId}/${provider}/${id}`;
  return { scope, registration, oauth, evidence, account, grant, reference };
}

export function refreshDatabase(principal, row, now) {
  return {
    async withTenant(_, work) {
      return work({
        async query(sql, args) {
          const one = (value) => ({ rows: [value], rowCount: 1 });
          if (sql.includes("lock_current_operator"))
            return one({ role: principal.role });
          if (sql.includes("FROM tenant_memberships"))
            return one({ id: "member" });
          if (sql.includes("privileged_reauth"))
            return one({ privileged_reauth_minutes: 5 });
          if (sql.includes("FOR SHARE OF t,a"))
            return one({ adapter_id: "adapter" });
          if (sql.includes("FOR UPDATE OF c,r")) return one(row);
          if (sql.includes("UPDATE messaging_connection_revisions")) {
            row.refresh_claim_sha256 = args[3];
            row.refresh_claim_deadline = new Date(args[4]);
          }
          if (sql.includes("WHERE clock_timestamp()"))
            return { rowCount: Number(args[0] <= now && now < args[1]) };
          return one({});
        },
      });
    },
  };
}
