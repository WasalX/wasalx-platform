import { Injectable, ServiceUnavailableException } from "@nestjs/common";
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

type IdentityUser = {
  id: string;
  emailVerified?: boolean;
  requiredActions?: string[];
};

/**
 * Creates staff sign-in accounts in the identity provider. Without
 * IDENTITY_PROVISIONER_CLIENT_SECRET the installation keeps its accounts
 * elsewhere, and invitees are sent straight to sign-in.
 */
@Injectable()
export class IdentityAccountsService {
  private token: { value: string; expiresAt: number } | undefined;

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
    const [firstName = "", ...rest] = displayName.trim().split(/\s+/u);
    const response = await this.admin("POST", "/users", {
      username: email,
      email,
      emailVerified: false,
      enabled: true,
      firstName,
      lastName: rest.join(" "),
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
      enabled: true,
      firstName: account.firstName,
      lastName: account.lastName,
      requiredActions: ["CONFIGURE_TOTP"],
      credentials: [
        { type: "password", value: account.password, temporary: false },
      ],
    };
    const existing = await this.find(account.email);
    if (existing && !reserved(existing)) return "exists";
    const response = existing
      ? await this.admin("PUT", `/users/${encodeURIComponent(existing.id)}`, {
          ...existing,
          ...details,
        })
      : await this.admin("POST", "/users", {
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
    throw unavailable(`create_${response.status}`);
  }

  private async find(email: string): Promise<IdentityUser | undefined> {
    for (const field of ["email", "username"]) {
      const query = new URLSearchParams({
        [field]: email,
        exact: "true",
        max: "1",
        briefRepresentation: "false",
      });
      const response = await this.admin("GET", `/users?${query}`);
      const users =
        response.status === 200 ? await boundedJson(response) : undefined;
      if (!Array.isArray(users)) throw unavailable(`lookup_${response.status}`);
      const user = users[0] as IdentityUser | undefined;
      if (user && typeof user.id !== "string")
        throw unavailable("lookup_invalid");
      if (user) return user;
    }
    return undefined;
  }

  /** Calls the staff realm's admin API as the provisioner client. */
  async admin(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ) {
    const { base, realm } = identityRealm();
    const send = async () =>
      request(`${base}/admin/realms/${realm}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${await this.accessToken()}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const response = await send();
    if (response.status !== 401) return response;
    // The realm keys or the client secret changed since the token was issued.
    await response.body?.cancel();
    this.token = undefined;
    return send();
  }

  private async accessToken() {
    if (this.token && this.token.expiresAt > Date.now())
      return this.token.value;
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
    if (response.status !== 200) throw unavailable(`token_${response.status}`);
    const issued = (await boundedJson(response)) as {
      access_token?: unknown;
      expires_in?: unknown;
    } | null;
    if (typeof issued?.access_token !== "string" || !issued.access_token)
      throw unavailable("token_invalid");
    const lifetimeSeconds = Math.max(Number(issued.expires_in) || 0, 0);
    this.token = {
      value: issued.access_token,
      expiresAt: Date.now() + Math.max(lifetimeSeconds - 30, 0) * 1_000,
    };
    return issued.access_token;
  }
}

function reserved(user: IdentityUser) {
  return (
    user.emailVerified !== true &&
    (user.requiredActions ?? []).includes("UPDATE_PASSWORD")
  );
}

/** The realm that signs staff tokens is the realm that holds staff accounts. */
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
