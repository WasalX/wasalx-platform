import { oidcTransactionCookieName } from "../../../lib/oidc-transaction-cookies";
import { mailboxOAuthLifetimeSeconds } from "../../../packages/core/src/mailbox-oauth-contract";

export const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
};
export const family = "wasalx_mailbox_oauth";

export function transactionCookie(state: string, value = "") {
  const name = oidcTransactionCookieName(family, state, true);
  const age = value ? mailboxOAuthLifetimeSeconds : 0;
  return `${name}=${value}; Path=/; Max-Age=${age}; Secure; HttpOnly; SameSite=Lax`;
}
