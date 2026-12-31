/** Answer of GET /v1/settings/company-sign-in, and of every change to it. */
export type CompanySignInSettings = {
  /** False when this installation cannot add sign-in providers. */
  available: boolean;
  callback_url: string;
  /** The current session came through this company sign-in, which proves it works. */
  signed_in_with_it: boolean;
  provider: {
    protocol: "oidc" | "saml";
    name: string;
    issuer: string;
    client_id: string;
    required: boolean;
    version: number;
    saml_entity_id?: string | null;
    saml_sso_url?: string | null;
    saml_certificate?: string | null;
  } | null;
  domains: Array<{
    domain: string;
    verified: boolean;
    record_name: string;
    record_value: string;
  }>;
};

export type CompanySignInChange =
  | { action: "read" | "remove" }
  | { action: "save" | "require" | "addDomain"; body: Record<string, unknown> }
  | { action: "checkDomain" | "removeDomain"; domain: string };

/** Where each change goes in the control API. */
export function companySignInRequest(change: CompanySignInChange) {
  const path = "/v1/settings/company-sign-in";
  switch (change.action) {
    case "read":
      return { path, method: "GET" };
    case "save":
      return { path, method: "PUT", body: change.body };
    case "remove":
      return { path, method: "DELETE" };
    case "require":
      return { path: `${path}/required`, method: "PUT", body: change.body };
    case "addDomain":
      return { path: `${path}/domains`, method: "POST", body: change.body };
    case "checkDomain":
      return {
        path: `${path}/domains/${encodeURIComponent(change.domain)}/check`,
        method: "POST",
      };
    case "removeDomain":
      return {
        path: `${path}/domains/${encodeURIComponent(change.domain)}`,
        method: "DELETE",
      };
  }
}
