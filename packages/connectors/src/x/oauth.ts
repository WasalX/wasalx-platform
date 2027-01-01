import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";

const authorizeUrl = "https://x.com/i/oauth2/authorize";
const tokenUrl = "https://api.x.com/2/oauth2/token";
const identityUrl = "https://api.x.com/2/users/me";
const transactionLifetimeMs = 10 * 60_000;
const id = z.string().min(1).max(256).regex(/^\S+$/u);
const accountId = z.string().regex(/^[1-9][0-9]{0,18}$/u);
const opaque = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/u);
const resolvedSecret = opaque.refine((value) => !value.startsWith("secret://"));
const nonce = z.string().regex(/^[\w-]{43}$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const connection = z.strictObject({ tenantId: id, connectionId: id });
const actor = connection.extend({ userId: id });
const scope = z.enum([
  "users.read",
  "tweet.read",
  "tweet.write",
  "dm.read",
  "dm.write",
  "media",
  "offline.access",
]);
const scopes = z
  .array(scope)
  .max(scope.options.length)
  .refine(
    (values) =>
      new Set(values).size === values.length &&
      values.includes("users.read") &&
      values.includes("tweet.read") &&
      (!values.includes("dm.write") || values.includes("dm.read")),
  );
const grant = connection.extend({
  revision: id,
  clientId: z.string().regex(/^[\w-]{1,256}={0,2}$/u),
  mode: z.enum(["public", "confidential"]),
  scopes,
  accountId: accountId.optional(),
});
const app = grant
  .extend({ clientSecret: resolvedSecret.optional() })
  .refine(
    (value) =>
      (value.mode === "confidential") === (value.clientSecret !== undefined) &&
      value.clientSecret !== value.clientId,
  );
const key = actor.extend({ stateHash: digest });
const transaction = key.extend({
  verifier: nonce,
  configHash: digest,
  expiresAt: z.number().int().positive(),
});
export const xOAuthBoundGrant = grant.extend({ accountId });
export const xOAuthAccessToken = opaque.regex(/^[A-Za-z0-9._~+/-]+=*$/u);
const refreshClaim = xOAuthBoundGrant.extend({
  claimId: id,
  refreshToken: resolvedSecret,
});
const tokens = z.object({
  token_type: z.string().regex(/^bearer$/iu),
  access_token: xOAuthAccessToken,
  expires_in: z.number().int().positive(),
  refresh_token: resolvedSecret.optional(),
  scope: z
    .string()
    .max(256)
    .transform((s) => s.split(" "))
    .pipe(scopes),
  error: z.never().optional(),
  errors: z.never().optional(),
});
const identity = z.object({
  data: z.object({ id: accountId }),
  errors: z.never().optional(),
  error: z.never().optional(),
});

type Connection = z.infer<typeof connection>;
type Actor = z.infer<typeof actor>;
type App = z.infer<typeof app>;
type Proof = { callback: z.infer<typeof key> } | { claimId: string };
type BoundGrant = z.infer<typeof xOAuthBoundGrant>;
type Credentials = BoundGrant & {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
};

/** Server-only port. #1843 owns authorization, tenant isolation and encrypted storage. */
export interface XOAuthStore {
  loadApp(binding: Connection): Promise<App>;
  create(attempt: z.infer<typeof transaction>): Promise<boolean>;
  /** Atomically consume once by every key field, before any network I/O. */
  consume(
    binding: z.infer<typeof key>,
  ): Promise<z.infer<typeof transaction> | null>;
  /** Atomically match every grant field and claim once. On mismatch return null without mutation. */
  claimRefresh(
    expected: BoundGrant,
  ): Promise<z.infer<typeof refreshClaim> | null>;
  /** Replace the entire credential pair only for the current proof, revision and account. */
  commit(proof: Proof, credentials: Credentials): Promise<boolean>;
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function randomNonce() {
  return randomBytes(32).toString("base64url");
}

function validate<T>(schema: z.ZodType<T>, value: unknown, reason: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Error(reason);
  return result.data;
}

async function persisted<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch {
    // Storage failures can contain full queries, credentials or provider payloads.
    throw new Error("X OAuth storage failed");
  }
}

function sameConnection(left: Connection, right: Connection) {
  return (
    left.tenantId === right.tenantId && left.connectionId === right.connectionId
  );
}

function grantIdentity(client: App) {
  const { tenantId, connectionId, clientId, mode, revision } = client;
  return { tenantId, connectionId, clientId, mode, revision };
}

function sameScopes(left: App["scopes"], right: App["scopes"]) {
  return (
    left.length === right.length && left.every((value) => right.includes(value))
  );
}

export function sameXGrant(expected: App, current: BoundGrant) {
  return (
    sameConnection(expected, current) &&
    current.accountId === expected.accountId &&
    current.clientId === expected.clientId &&
    current.mode === expected.mode &&
    current.revision === expected.revision &&
    sameScopes(expected.scopes, current.scopes)
  );
}

function configHash(app: App, redirectUri: string) {
  return hash(
    JSON.stringify([
      app.revision,
      app.mode,
      app.clientId,
      app.accountId,
      [...app.scopes].sort(),
      redirectUri,
    ]),
  );
}

export {
  grant as xOAuthGrant,
  configHash as xOAuthConfigHash,
  sameScopes as sameXOAuthScopes,
};

export function validateXOAuthRedirect(redirectUri: string) {
  const url =
    typeof redirectUri === "string" && redirectUri.length <= 2048
      ? URL.parse(redirectUri)
      : null;
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href !== redirectUri ||
    /[?#]/u.test(redirectUri)
  ) {
    throw new Error("X OAuth redirect configuration invalid");
  }
}

export function createXOAuth({
  store,
  redirectUri,
  fetchImpl,
  now = Date.now,
}: {
  store: XOAuthStore;
  /** Exact registered URI from trusted deployment config. Never from a request or tenant. */
  redirectUri: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}) {
  validateXOAuthRedirect(redirectUri);

  async function load(binding: Connection) {
    const expected = {
      tenantId: binding.tenantId,
      connectionId: binding.connectionId,
    };
    const client = validate(
      app,
      await persisted(() => store.loadApp(expected)),
      "X OAuth app invalid",
    );
    if (!sameConnection(client, binding))
      throw new Error("X OAuth app mismatch");
    return client;
  }

  async function request(
    endpoint: typeof tokenUrl | typeof identityUrl,
    init: RequestInit,
  ) {
    let response;
    try {
      response = await fetchOnceWithPool(
        endpoint,
        {
          ...init,
          signal: AbortSignal.timeout(10_000),
        },
        getSharedOutboundHttpPool("x"),
        fetchImpl,
      );
    } catch {
      throw new Error("X OAuth transport failed");
    }
    if (response.status !== 200) {
      cancelResponseBody(response);
      if (response.status === 429) throw new Error("X OAuth rate limited");
      if (response.status >= 500)
        throw new Error("X OAuth service unavailable");
      throw new Error("X OAuth request rejected");
    }
    try {
      const bytes = await readBoundedBytes(
        response,
        32_768,
        () => new Error("response too large"),
      );
      return JSON.parse(UTF8_FATAL_DECODER.decode(bytes)) as unknown;
    } catch {
      throw new Error("X OAuth response invalid");
    }
  }

  async function exchange(client: App, proof: Proof, body: URLSearchParams) {
    const headers = new Headers({
      "content-type": "application/x-www-form-urlencoded",
    });
    if (client.mode === "public") body.set("client_id", client.clientId);
    else {
      const basic = Buffer.from(
        `${client.clientId}:${client.clientSecret}`,
      ).toString("base64");
      headers.set("authorization", `Basic ${basic}`);
    }
    // Neither grant can safely be retried after an ambiguous response.
    const started = now();
    const result = validate(
      tokens,
      await request(tokenUrl, { method: "POST", body, headers }),
      "X OAuth grant invalid",
    );
    const expiresAt = started + result.expires_in * 1000;
    if (
      !Number.isSafeInteger(expiresAt) ||
      !sameScopes(client.scopes, result.scope) ||
      client.scopes.includes("offline.access") !==
        Boolean(result.refresh_token) ||
      result.refresh_token === result.access_token ||
      result.access_token === body.get("refresh_token") ||
      result.refresh_token === body.get("refresh_token")
    ) {
      throw new Error("X OAuth grant mismatch");
    }
    const { data } = validate(
      identity,
      await request(identityUrl, {
        method: "GET",
        headers: { authorization: `Bearer ${result.access_token}` },
      }),
      "X OAuth identity invalid",
    );
    if (client.accountId && client.accountId !== data.id)
      throw new Error("X OAuth account mismatch");
    if (expiresAt <= now()) throw new Error("X OAuth grant expired");
    const summary = { accountId: data.id, scopes: result.scope, expiresAt };
    const saved = await persisted(() =>
      store.commit(proof, {
        ...grantIdentity(client),
        ...summary,
        accessToken: result.access_token,
        refreshToken: result.refresh_token,
      }),
    );
    if (saved !== true) throw new Error("X OAuth grant superseded");
    return summary;
  }

  return {
    async start(input: Actor) {
      const binding = validate(actor, input, "X OAuth actor invalid");
      const client = await load(binding);
      const state = randomNonce();
      const verifier = randomNonce();
      const created = await persisted(() =>
        store.create({
          ...binding,
          stateHash: hash(state),
          verifier,
          configHash: configHash(client, redirectUri),
          expiresAt: now() + transactionLifetimeMs,
        }),
      );
      if (created !== true) throw new Error("X OAuth start failed");
      const authorization = new URL(authorizeUrl);
      authorization.search = new URLSearchParams({
        response_type: "code",
        client_id: client.clientId,
        redirect_uri: redirectUri,
        scope: client.scopes.join(" "),
        state,
        code_challenge: createHash("sha256")
          .update(verifier)
          .digest("base64url"),
        code_challenge_method: "S256",
      }).toString();
      return authorization.href;
    },

    async callback(input: Actor, params: URLSearchParams) {
      const binding = validate(actor, input, "X OAuth actor invalid");
      const denied = params.has("error");
      const codes = params.getAll("code");
      const [state] = validate(
        z.tuple([nonce]),
        params.getAll("state"),
        "X OAuth state invalid",
      );
      const lookup = { ...binding, stateHash: hash(state) };
      const attempt = validate(
        transaction,
        await persisted(() => store.consume(lookup)),
        "X OAuth transaction unavailable",
      );
      const remaining = attempt.expiresAt - now();
      if (
        !sameConnection(binding, attempt) ||
        binding.userId !== attempt.userId ||
        lookup.stateHash !== attempt.stateHash ||
        !(remaining > 0 && remaining <= transactionLifetimeMs)
      ) {
        throw new Error("X OAuth transaction invalid");
      }
      if (denied) throw new Error("X OAuth authorization denied");
      const [code] = validate(
        z.tuple([opaque.max(2048)]),
        codes,
        "X OAuth code invalid",
      );
      const client = await load(binding);
      if (attempt.configHash !== configHash(client, redirectUri))
        throw new Error("X OAuth configuration changed");
      return exchange(
        client,
        { callback: lookup },
        new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: attempt.verifier,
        }),
      );
    },

    async refresh(input: Connection) {
      const binding = validate(connection, input, "X OAuth connection invalid");
      const client = await load(binding);
      const { accountId, scopes } = client;
      if (!accountId || !scopes.includes("offline.access"))
        throw new Error("X OAuth refresh disabled");
      const expected = { ...grantIdentity(client), accountId, scopes };
      const claim = validate(
        refreshClaim,
        await persisted(() => store.claimRefresh(expected)),
        "X OAuth refresh unavailable",
      );
      if (!sameXGrant(client, claim)) {
        throw new Error("X OAuth refresh mismatch");
      }
      return exchange(
        client,
        { claimId: claim.claimId },
        new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: claim.refreshToken,
        }),
      );
    },
  };
}
