/** Answer of GET /v1/account, and of every change to devices and authenticators. */
export type OwnAccount = {
  name: string;
  /** The person signed in through their company, which keeps their password. */
  company_sign_in: boolean;
  /** False when this installation cannot read the identity provider. */
  available: boolean;
  password_changed_at?: string | null;
  authenticators: Array<{
    id: string;
    label: string | null;
    created_at: string;
  }>;
  sessions: Array<{
    id: string;
    address: string | null;
    started_at: string;
    last_active_at: string;
    current: boolean;
  }>;
};

export type OwnAccountChange =
  | { action: "read" }
  | { action: "rename"; name: unknown }
  /** One device, or `others` for every other one. */
  | { action: "signOut"; session: string }
  | { action: "removeAuthenticator"; authenticator: string };

/** Where each change goes in the control API. */
export function ownAccountRequest(change: OwnAccountChange) {
  const path = "/v1/account";
  switch (change.action) {
    case "read":
      return { path, method: "GET" };
    case "rename":
      return {
        path: `${path}/name`,
        method: "PUT",
        body: JSON.stringify({ name: change.name }),
      };
    case "signOut":
      return {
        path: `${path}/sessions/${encodeURIComponent(change.session)}`,
        method: "DELETE",
      };
    case "removeAuthenticator":
      return {
        path: `${path}/authenticators/${encodeURIComponent(change.authenticator)}`,
        method: "DELETE",
      };
  }
}
