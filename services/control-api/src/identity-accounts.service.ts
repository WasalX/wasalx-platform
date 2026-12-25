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

  async exists(email: string) {
    for (const field of ["email", "username"]) {
      const query = new URLSearchParams({
        [field]: email,
        exact: "true",
        max: "1",
      });
      const response = await this.admin(`/users?${query}`);
      const users =
        response.status === 200 ? await boundedJson(response) : undefined;
      if (!Array.isArray(users)) throw unavailable(`lookup_${response.status}`);
      if (users.length > 0) return true;
    }
    return false;
  }

  /**
   * The caller must have proved control of the address, because the account
   * starts with a verified email. The person enrolls two-step sign-in the first
   * time they sign in.
   */
  async create(
    account: NewIdentityAccount,
  ): Promise<"created" | "exists" | "password_rejected"> {
    const response = await this.admin("/users", {
      username: account.email,
      email: account.email,
      emailVerified: true,
      enabled: true,
      firstName: account.firstName,
      lastName: account.lastName,
      requiredActions: ["CONFIGURE_TOTP"],
      credentials: [
        { type: "password", value: account.password, temporary: false },
      ],
    });
    if (response.status === 201) {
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

  private async admin(path: string, body?: unknown) {
    const { base, realm } = identityRealm();
    const send = async () =>
      request(`${base}/admin/realms/${realm}${path}`, {
        method: body === undefined ? "GET" : "POST",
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

async function boundedJson(response: Response): Promise<unknown> {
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

function unavailable(reason: string) {
  recordStructuredLog("error", "identity_accounts.unavailable", { reason });
  return new ServiceUnavailableException({
    code: "IDENTITY_PROVIDER_UNAVAILABLE",
    message: "The sign-in service is temporarily unavailable",
  });
}
