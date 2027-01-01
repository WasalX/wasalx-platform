import assert from "node:assert/strict";

export function assertRedacted(rows, secret, scope, ...grants) {
  const { accountId, mailboxAddress, redirectUri, clientId } = scope;
  const tokens = grants.flatMap((g) => [g.accessToken, g.refreshToken]);
  const serialized = JSON.stringify(rows);
  const fields = [secret, accountId, mailboxAddress, redirectUri, clientId];
  for (const sensitive of [...fields, ...tokens])
    assert.equal(serialized.includes(sensitive), false);
}
export function mailboxGrant(now) {
  return {
    accessToken: "first-access",
    refreshToken: "first-refresh",
    expiresAt: now + 3600000,
  };
}
