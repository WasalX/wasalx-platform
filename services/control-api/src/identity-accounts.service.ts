import {
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { recordStructuredLog } from "@wasalx/observability";

/** The confidential Keycloak client that may only manage users of the staff realm. */
const PROVISIONER_CLIENT_ID = "wasalx-account-provisioner";
const REQUEST_TIMEOUT_MS = 5_000;
const MAXIMUM_RESPONSE_BYTES = 64 * 1024;

export type NewIdentityAccount = {
  email: string;
  firstName: string;
  lastName: string;
  password: string;
};

const changeKinds = {
  UPDATE_PASSWORD: "password_changed",
  UPDATE_TOTP: "authenticator_added",
} as const;

export type SignInChange = {
  id: string;
  subject: string;
  kind: (typeof changeKinds)[keyof typeof changeKinds];
  at: string;
};

export type IdentityIntent = {
  active: boolean;
  revision: string;
  authority: string;
  logout_required: boolean;
};

export type IdentityOutcome =
  "DISABLED" | "RESTORED" | "ACTIVE" | "UNOWNED" | "MISSING";

type IdentityUser = {
  enabled?: boolean;
  id: string;
  emailVerified?: boolean;
  requiredActions?: string[];
};

/** The epoch counts invalidations, so a token shows which ones it predates. */
type AccessToken = { value: string; expiresAt: number; epoch: number };

/**
 * Creates staff sign-in accounts in the identity provider. Without
 * IDENTITY_PROVISIONER_CLIENT_SECRET the installation keeps its accounts
 * elsewhere, and invitees are sent straight to sign-in.
 */
@Injectable()
export class IdentityAccountsService implements OnModuleDestroy {
  private token: AccessToken | undefined;
  private tokenRequest: Promise<AccessToken> | undefined;
  private tokenEpoch = 0;

  onModuleDestroy() {
    this.forgetToken();
  }

  get enabled() {
    return Boolean(process.env.IDENTITY_PROVISIONER_CLIENT_SECRET);
  }

  /** "reserved" is an account made for a workspace owner who has not set it up yet. */
  async state(email: string): Promise<"none" | "reserved" | "ready"> {
    const user = await this.find(email);
    if (!user) return "none";
    return reserved(user) ? "reserved" : "ready";
  }

  /** The identity ID for an address, creating an account that nobody can sign in to yet if there is none. */
  async reserve(email: string, displayName: string) {
    const existing = await this.find(email);
    if (existing) {
      // An unproved address could be someone else's claim to it, and this person becomes an owner.
      if (existing.emailVerified === true || reserved(existing))
        return existing.id;
      return null;
    }
    const response = await this.admin("POST", "/users", {
      username: email,
      email,
      emailVerified: false,
      enabled: true,
      ...personName(displayName),
      requiredActions: ["UPDATE_PASSWORD", "CONFIGURE_TOTP"],
    });
    await response.body?.cancel();
    // 409 means a concurrent request created it first.
    if (response.status !== 201 && response.status !== 409)
      throw unavailable(`reserve_${response.status}`);
    const created = await this.find(email);
    if (!created) throw unavailable("reserve_missing");
    return created.id;
  }

  /**
   * The caller must have proved control of the address, because the account
   * ends up with a verified email. The person enrolls two-step sign-in the first
   * time they sign in.
   */
  async create(
    account: NewIdentityAccount,
  ): Promise<"created" | "exists" | "password_rejected"> {
    const details = {
      emailVerified: true,
      firstName: account.firstName,
      lastName: account.lastName,
      requiredActions: ["CONFIGURE_TOTP"],
      credentials: [
        { type: "password", value: account.password, temporary: false },
      ],
    };
    const existing = await this.find(account.email);
    if (existing && (!reserved(existing) || existing.enabled !== true))
      return "exists";
    const response = existing
      ? await this.admin("PUT", userPath(existing.id), details)
      : await this.admin("POST", "/users", {
          enabled: true,
          username: account.email,
          email: account.email,
          ...details,
        });
    if (response.status === (existing ? 204 : 201)) {
      await response.body?.cancel();
      return "created";
    }
    if (response.status === 409) {
      await response.body?.cancel();
      return "exists";
    }
    if (response.status === 400) {
      const body = (await boundedJson(response)) as { error?: unknown } | null;
      if (
        typeof body?.error === "string" &&
        body.error.startsWith("invalidPassword")
      )
        return "password_rejected";
    }
    discardBody(response);
    throw unavailable(`create_${response.status}`);
  }

  /** How this person signs in, without any secret. */
  async credentials(subject: string) {
    return (await this.list(`${userPath(subject)}/credentials`)).map(
      (entry) => ({
        id: String(entry.id),
        type: String(entry.type),
        label: typeof entry.userLabel === "string" ? entry.userLabel : null,
        createdAt: new Date(Number(entry.createdDate)).toISOString(),
      }),
    );
  }

  async sessions(subject: string) {
    return (await this.list(`${userPath(subject)}/sessions`)).map((entry) => ({
      id: String(entry.id),
      address: typeof entry.ipAddress === "string" ? entry.ipAddress : null,
      startedAt: new Date(Number(entry.start)).toISOString(),
      lastActiveAt: new Date(Number(entry.lastAccess)).toISOString(),
    }));
  }

  /** Ends the session everywhere: the identity provider tells the portal and the help desk. */
  async endSession(id: string) {
    await this.remove(`/sessions/${encodeURIComponent(id)}`);
  }

  /** Only the provider can compare a disable receipt and change enabled atomically. */
  async offboard(
    subject: string,
    intent: IdentityIntent,
  ): Promise<IdentityOutcome> {
    if (intent.active) {
      // A final loss may still owe a logout, even after a new invitation.
      if (intent.logout_required) await this.logout(subject, true);
      return this.reconcileMembership(subject, intent);
    }
    try {
      return await this.reconcileMembership(subject, intent);
    } finally {
      // Revocation must not depend on a successful disable response.
      await this.logout(subject);
    }
  }

  private async reconcileMembership(
    subject: string,
    { active, authority, revision }: IdentityIntent,
  ): Promise<IdentityOutcome> {
    const result = await this.admin(
      "PUT",
      `/wasalx-membership/${encodeURIComponent(subject)}`,
      { authority, revision, active },
    );
    if (result.status === 404 && !active) {
      // A rolling upgrade can still reach the previous image. A legacy
      // disable has no ownership receipt and can never authorize a restore.
      discardBody(result);
      const disabled = await this.admin("PUT", userPath(subject), {
        enabled: false,
      });
      discardBody(disabled);
      if (disabled.status === 404) return "MISSING";
      if (disabled.status === 204) return "UNOWNED";
      throw unavailable(`offboard_disable_${disabled.status}`);
    }
    if (result.status !== 200) {
      discardBody(result);
      throw unavailable(`membership_reconcile_${result.status}`);
    }
    const receipt = (await boundedJson(result)) as {
      revision?: unknown;
      state?: unknown;
    } | null;
    if (receipt?.revision === revision) {
      const state = receipt.state;
      if (state === "UNOWNED" || state === "MISSING") return state;
      if (active && (state === "RESTORED" || state === "ACTIVE")) return state;
      if (!active && state === "DISABLED") return state;
    }
    throw unavailable("membership_receipt_invalid");
  }

  private async logout(subject: string, beforeRestore = false) {
    const logout = await this.admin("POST", `${userPath(subject)}/logout`);
    discardBody(logout);
    if (logout.status !== 204 && (beforeRestore || logout.status !== 404))
      throw unavailable(`offboard_logout_${logout.status}`);
  }

  async removeCredential(subject: string, id: string) {
    await this.remove(
      `${userPath(subject)}/credentials/${encodeURIComponent(id)}`,
    );
  }

  async rename(subject: string, name: string) {
    const path = userPath(subject);
    // Never replay a stale enabled flag during a concurrent offboarding.
    const response = await this.admin("PUT", path, personName(name));
    await response.body?.cancel();
    if (response.status !== 204) throw unavailable(`rename_${response.status}`);
  }

  /** One page of what people changed at the identity provider itself, oldest first. */
  async changes(since: number, first: number) {
    const query = new URLSearchParams({
      dateFrom: String(since),
      direction: "asc",
      first: String(first),
      max: "50",
    });
    for (const type of Object.keys(changeKinds)) query.append("type", type);
    const events = await this.list(`/events?${query}`);
    return {
      read: events.length,
      changes: events
        .filter(({ userId }) => typeof userId === "string")
        .map((event) => ({
          id: String(event.id),
          subject: String(event.userId),
          kind: changeKinds[String(event.type) as keyof typeof changeKinds],
          at: new Date(Number(event.time)).toISOString(),
        })),
    };
  }

  private async list(path: string) {
    const response = await this.admin("GET", path);
    const entries = await boundedJson(response);
    if (response.status !== 200 || !Array.isArray(entries))
      throw unavailable(`list_${response.status}`);
    return entries as Record<string, unknown>[];
  }

  private async remove(path: string) {
    const response = await this.admin("DELETE", path);
    await response.body?.cancel();
    if (response.status !== 204 && response.status !== 404)
      throw unavailable(`remove_${response.status}`);
  }

  /**
   * Both fields are looked up at once, but a match by email address wins, and
   * then the outcome of the user name lookup does not matter.
   */
  private async find(email: string): Promise<IdentityUser | undefined> {
    const byEmail = this.lookup("email", email);
    const byUsername = this.lookup("username", email);
    // Awaited only when needed; until then its failure must not be unhandled.
    byUsername.catch(() => undefined);
    return (await byEmail) ?? (await byUsername);
  }

  private async lookup(
    field: "email" | "username",
    value: string,
  ): Promise<IdentityUser | undefined> {
    const query = new URLSearchParams({
      [field]: value,
      exact: "true",
      max: "1",
      briefRepresentation: "false",
    });
    const response = await this.admin("GET", `/users?${query}`);
    if (response.status !== 200) {
      discardBody(response);
      throw unavailable(`lookup_${response.status}`);
    }
    const users = await boundedJson(response);
    if (!Array.isArray(users)) throw unavailable("lookup_200");
    const user = users[0] as IdentityUser | undefined;
    if (user && typeof user.id !== "string")
      throw unavailable("lookup_invalid");
    return user || undefined;
  }

  /** Calls the staff realm's admin API as the provisioner client. */
  async admin(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    const { base, realm } = identityRealm();
    const send = (token: AccessToken) =>
      request(`${base}/admin/realms/${realm}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token.value}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const token = await this.accessToken();
    const response = await send(token);
    if (response.status !== 401) return response;
    // The realm keys or the client secret changed since the token was issued.
    discardBody(response);
    // A token from an earlier epoch was already replaced after someone else's 401.
    if (token.epoch === this.tokenEpoch) this.forgetToken();
    return send(await this.accessToken());
  }

  /** Also disowns a running token request: nobody joins it and it stores nothing. */
  private forgetToken() {
    this.tokenEpoch += 1;
    this.token = undefined;
    this.tokenRequest = undefined;
  }

  /** Callers that need a new token at the same time share one request for it. */
  private async accessToken(): Promise<AccessToken> {
    if (this.token && this.token.expiresAt > Date.now()) return this.token;
    if (this.tokenRequest) return this.tokenRequest;
    const issuing = this.issueToken(this.tokenEpoch);
    this.tokenRequest = issuing;
    try {
      const token = await issuing;
      if (token.epoch === this.tokenEpoch) this.token = token;
      return token;
    } finally {
      if (this.tokenRequest === issuing) this.tokenRequest = undefined;
    }
  }

  private async issueToken(epoch: number): Promise<AccessToken> {
    const { base, realm } = identityRealm();
    const response = await request(
      `${base}/realms/${realm}/protocol/openid-connect/token`,
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: PROVISIONER_CLIENT_ID,
          client_secret: process.env.IDENTITY_PROVISIONER_CLIENT_SECRET ?? "",
        }),
      },
    );
    if (response.status !== 200) {
      discardBody(response);
      throw unavailable(`token_${response.status}`);
    }
    const issued = (await boundedJson(response)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (typeof issued?.access_token !== "string" || !issued.access_token)
      throw unavailable("token_invalid");
    const lifetimeSeconds = Math.max(Number(issued.expires_in) || 0, 0);
    return {
      value: issued.access_token,
      expiresAt: Date.now() + Math.max(lifetimeSeconds - 30, 0) * 1_000,
      epoch,
    };
  }
}

/** Releases the connection of a response whose body nobody reads. */
function discardBody(response: Response) {
  void response.body?.cancel().catch(() => undefined);
}

function reserved(user: IdentityUser) {
  return (
    user.emailVerified !== true &&
    (user.requiredActions ?? []).includes("UPDATE_PASSWORD")
  );
}

/** The realm that signs staff tokens is the realm that holds staff accounts. */
function userPath(subject: string) {
  return `/users/${encodeURIComponent(subject)}`;
}

function personName(name: string) {
  const [firstName = "", ...rest] = name.trim().split(/\s+/u);
  return { firstName, lastName: rest.join(" ") };
}

function identityRealm() {
  const jwks =
    process.env.OIDC_JWKS_URI ??
    `${(process.env.OIDC_ISSUER ?? "").replace(/\/$/u, "")}/protocol/openid-connect/certs`;
  const match =
    /^(https?:\/\/[^?#]+?)\/realms\/([A-Za-z0-9_-]+)\/protocol\/openid-connect\/certs$/u.exec(
      jwks,
    );
  if (!match) throw unavailable("realm_unconfigured");
  return { base: match[1]!, realm: match[2]! };
}

async function request(url: string, init: RequestInit) {
  try {
    return await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw unavailable("unreachable");
  }
}

export async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAXIMUM_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error("response too large");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw unavailable("response_invalid");
  }
}

export function unavailable(reason: string) {
  recordStructuredLog("error", "identity_accounts.unavailable", { reason });
  return new ServiceUnavailableException({
    code: "IDENTITY_PROVIDER_UNAVAILABLE",
    message: "The sign-in service is temporarily unavailable",
  });
}
