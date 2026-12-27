/** The identity provider's name for a workspace's own sign-in. Tokens carry it as `identity_provider`. */
export function companySignInAlias(tenantId: string) {
  return `ws-${tenantId.toLowerCase()}`;
}

const ALIAS =
  /^ws-([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/u;

/** The workspace whose company sign-in issued a token, or null for WasalX's own sign-in. */
export function companySignInWorkspace(identityProvider: string | undefined) {
  return ALIAS.exec(identityProvider ?? "")?.[1] ?? null;
}

const DOMAIN =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/** A lowercase email domain such as example.com, or null. */
export function signInDomain(value: unknown) {
  if (typeof value !== "string") return null;
  const domain = value.trim().toLowerCase();
  return domain.length <= 253 && DOMAIN.test(domain) ? domain : null;
}

export function emailDomain(email: string) {
  return signInDomain(email.slice(email.lastIndexOf("@") + 1));
}
