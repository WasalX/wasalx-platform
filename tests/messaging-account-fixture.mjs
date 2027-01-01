import { randomUUID } from "node:crypto";

// Synthetic equivalent of the protected registration authority. Use distinct
// revisions even when two installations are competing for the same account.
export function accountIdentity(
  { tenantId, connectionId, connectionVersion },
  provider,
  id,
  appId,
) {
  const registration = {
    tenantId,
    connectionId,
    actorId: randomUUID(),
    version: Number(connectionVersion),
    provider,
    channelType: provider.toUpperCase(),
    state: "PROVISIONING",
    revisionId: randomUUID().replaceAll("-", "").repeat(2),
  };
  const proof = {
    approvalId: randomUUID(),
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    registrationVersion: registration.version,
  };
  const apps = {
    accountProof(scope, linkedId) {
      if (scope.revisionId !== registration.revisionId || linkedId !== id)
        throw new Error("Synthetic account unavailable");
      return proof;
    },
    attemptRegistration() {
      return { provider, revisionId: registration.revisionId, appId };
    },
  };
  return {
    registration,
    apps,
    provider,
    ...(provider === "x" ? { accountId: id } : { businessId: id }),
  };
}
