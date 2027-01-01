import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  cancelResponseBody,
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import {
  assertPublicProviderEndpoint,
  type ResolveDns,
} from "../provider-endpoint-policy.js";
import { secretReference } from "../custom-http/schema.js";
import { ProviderError } from "../types.js";

const AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const TTL_MS = 10 * 60_000;
const stateSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
const appId = z.string().regex(/^A[A-Z0-9]{1,63}$/u);
const teamId = z.string().regex(/^T[A-Z0-9]{1,63}$/u);
const botUserId = z.string().regex(/^[UW][A-Z0-9]{1,63}$/u);
const identity = z.object({ teamId, appId, botUserId }).strict();
type Identity = z.infer<typeof identity>;

const contextSchema = z
  .object({
    tenantId: z.uuid(),
    actorId: z.uuid(),
    connectionId: z.uuid(),
    previous: identity.nullable(),
  })
  .strict();
export type SlackInstallContext = z.infer<typeof contextSchema>;

const botScope = z.enum([
  "chat:write",
  "channels:read",
  "channels:history",
  "groups:read",
  "groups:history",
  "im:read",
  "im:history",
  "mpim:read",
  "mpim:history",
  "files:read",
  "files:write",
  "reactions:read",
  "reactions:write",
]);
const authorization = z.object({
  clientId: z.string().regex(/^[0-9]{1,32}\.[0-9]{1,32}$/u),
  redirectUri: z
    .string()
    .max(2048)
    .refine((uri) => {
      if (!URL.canParse(uri)) return false;
      const url = new URL(uri);
      return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !uri.includes("?") &&
        !uri.includes("#") &&
        url.href === uri
      );
    }),
  scopes: z
    .array(botScope)
    .max(botScope.options.length)
    .refine(
      (values) =>
        values.includes("chat:write") && new Set(values).size === values.length,
    )
    .default(["chat:write"]),
});
const registration = authorization
  .extend({
    appId,
    clientSecretReference: secretReference.refine(
      (value) =>
        !value.split("/").some((part) => part === "." || part === ".."),
    ),
  })
  .strict();
export type SlackAppRegistration = z.input<typeof registration>;
const authorizeInput = authorization.extend({
  state: stateSchema,
  teamId: teamId.optional(),
});

function failure(
  reason: "CONFIG" | "STATE" | "CALLBACK" | "EXCHANGE" | "IDENTITY" | "STAGE",
) {
  return new ProviderError(
    "Slack installation failed. Restart authorization.",
    false,
    `SLACK_OAUTH_${reason}`,
    undefined,
    reason !== "STAGE" && reason !== "EXCHANGE",
  );
}

export function slackOAuthV2AuthorizeUrl(
  input: z.input<typeof authorizeInput>,
): string {
  const parsed = authorizeInput.safeParse(input);
  if (!parsed.success) throw failure("CONFIG");
  const { clientId, redirectUri, scopes, state, teamId } = parsed.data;
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: scopes.join(","),
    state,
    ...(teamId ? { team: teamId } : {}),
  }).toString();
  return url.href;
}

type Attempt = SlackInstallContext & { stateHash: string };
export type SlackOAuthDependencies = {
  // The tenant lifecycle must authorize the actor and load previous from the
  // current connection. Persist the digest only. Consume atomically once,
  // returning the original UTC expiry (epoch ms) or null on a miss.
  issue(attempt: Attempt & { expiresAt: number }): Promise<void>;
  consume(attempt: Attempt): Promise<number | null>;
  secrets: {
    resolveHmac(
      reference: string,
      owner: { kind: "exact"; expectedReference: string },
    ): Promise<string>;
  };
  now?: () => number;
  resolveDns?: ResolveDns;
  fetchImpl?: typeof fetch;
} & (DirectProvisioning | CredentialStaging);

type CredentialStaging = {
  // Bind this server callback to the authorized connection reservation.
  // The staging service owns reference allocation and durable cleanup.
  stage(
    installation: Identity,
    credentials: { primary: { accessToken: string } },
  ): Promise<{ stageId: string }>;
};
const stageReceipt = z.strictObject({ stageId: z.uuidv4() });

type DirectProvisioning = {
  // Check the connection version captured at issue and workspace ownership.
  // Reserve a fresh version with durable cleanup *before* writing the sidecar.
  // Only activation may adopt it. A lost write acknowledgement must never
  // cause deletion of the previous working credential.
  reserve(
    attempt: Attempt,
    installation: Identity & { secretReference: string },
  ): Promise<boolean>;
  provisioning: {
    storeBotActionCredential(
      reference: string,
      accessToken: string,
    ): Promise<void>;
  };
};

const grantSchema = z.object({
  ok: z.literal(true),
  token_type: z.literal("bot"),
  access_token: z
    .string()
    .min(16)
    .max(4096)
    .regex(/^xoxb-[A-Za-z0-9_-]+$/u),
  scope: z.string().max(512),
  team: z.object({ id: teamId }),
  app_id: appId,
  bot_user_id: botUserId,
  is_enterprise_install: z.literal(false).optional(),
  // No user grants or expiring tokens until rotation is available.
  authed_user: z
    .object({
      access_token: z.never().optional(),
      refresh_token: z.never().optional(),
      scope: z.never().optional(),
    })
    .optional(),
  refresh_token: z.never().optional(),
  expires_in: z.never().optional(),
});
const authTest = z.object({
  ok: z.literal(true),
  team_id: teamId,
  user_id: botUserId,
  bot_id: z.string().regex(/^B[A-Z0-9]{1,63}$/u),
  is_enterprise_install: z.literal(false).optional(),
});

export { identity as SlackIdentitySchema, authTest as SlackAuthTestSchema };
export const SlackBotTokenSchema = grantSchema.shape.access_token;

export class SlackOAuthV2 {
  readonly #app: z.output<typeof registration>;
  readonly #deps: SlackOAuthDependencies;

  constructor(app: SlackAppRegistration, dependencies: SlackOAuthDependencies) {
    const parsed = registration.safeParse(app);
    if (!parsed.success) throw failure("CONFIG");
    this.#app = parsed.data;
    this.#deps = dependencies;
  }

  #attempt(input: SlackInstallContext, state: string): Attempt {
    const parsed = contextSchema.safeParse(input);
    if (
      !parsed.success ||
      (parsed.data.previous && parsed.data.previous.appId !== this.#app.appId)
    )
      throw failure("STATE");
    // Key the full context and registration (including the exact redirect)
    // with the one-time state. Only the tag is stored, never the state.
    const stateHash = createHmac("sha256", state)
      .update(JSON.stringify(["slack-oauth-v2", parsed.data, this.#app]))
      .digest("hex");
    return { ...parsed.data, stateHash };
  }

  #now() {
    const now = (this.#deps.now ?? Date.now)();
    if (!Number.isSafeInteger(now)) throw failure("STATE");
    return now;
  }

  /** The authorization URL is for an immediate browser redirect only. */
  async start(
    context: SlackInstallContext,
  ): Promise<{ authorizationUrl: string }> {
    const state = randomBytes(32).toString("base64url");
    const attempt = this.#attempt(context, state);
    const authorizationUrl = slackOAuthV2AuthorizeUrl({
      ...this.#app,
      state,
      teamId: attempt.previous?.teamId,
    });
    try {
      await this.#deps.issue({ ...attempt, expiresAt: this.#now() + TTL_MS });
    } catch {
      throw failure("STATE");
    }
    return { authorizationUrl };
  }

  async #verifiedGrant(
    context: SlackInstallContext,
    callback: URLSearchParams,
  ) {
    if (!(callback instanceof URLSearchParams)) throw failure("CALLBACK");
    const states = callback.getAll("state");
    const state = stateSchema.safeParse(states[0]);
    if (states.length !== 1 || !state.success) throw failure("STATE");
    const attempt = this.#attempt(context, state.data);
    const codes = callback.getAll("code");
    const code = codes[0];
    const denied = callback.has("error");
    try {
      const expiry = await this.#deps.consume(attempt);
      const now = this.#now();
      if (
        expiry === null ||
        !Number.isSafeInteger(expiry) ||
        expiry <= now ||
        expiry > now + TTL_MS
      )
        throw failure("STATE");
    } catch {
      throw failure("STATE");
    }
    if (
      denied ||
      codes.length !== 1 ||
      !code ||
      !/^[\x21-\x7e]{1,2048}$/u.test(code)
    )
      throw failure("CALLBACK");

    const grant = await this.#exchange(code);
    const workspace = {
      teamId: grant.team.id,
      appId: grant.app_id,
      botUserId: grant.bot_user_id,
    };
    const previous = attempt.previous;
    if (
      workspace.appId !== this.#app.appId ||
      (previous &&
        (previous.teamId !== workspace.teamId ||
          previous.botUserId !== workspace.botUserId))
    )
      throw failure("IDENTITY");
    await this.#verify(workspace, grant.access_token);
    return { attempt, workspace, accessToken: grant.access_token };
  }

  async completeAndStage(
    context: SlackInstallContext,
    callback: URLSearchParams,
  ): Promise<Identity & { stageId: string }> {
    if (!("stage" in this.#deps) || typeof this.#deps.stage !== "function")
      throw failure("CONFIG");
    const { workspace, accessToken } = await this.#verifiedGrant(
      context,
      callback,
    );
    try {
      const { stageId } = stageReceipt.parse(
        await this.#deps.stage({ ...workspace }, { primary: { accessToken } }),
      );
      return { ...workspace, stageId };
    } catch {
      throw failure("STAGE");
    }
  }

  async complete(
    context: SlackInstallContext,
    callback: URLSearchParams,
  ): Promise<Identity & { secretReference: string }> {
    if ("stage" in this.#deps) throw failure("CONFIG");
    const { attempt, workspace, accessToken } = await this.#verifiedGrant(
      context,
      callback,
    );
    try {
      const reference = `secret://${attempt.tenantId}/connections/${attempt.connectionId}/slack/${randomUUID()}`;
      const reserved = await this.#deps.reserve(attempt, {
        ...workspace,
        secretReference: reference,
      });
      if (reserved !== true) throw failure("STAGE");
      await this.#deps.provisioning.storeBotActionCredential(
        reference,
        accessToken,
      );
      return { ...workspace, secretReference: reference };
    } catch {
      throw failure("STAGE");
    }
  }

  async #clientAuthorization() {
    const { clientId, clientSecretReference } = this.#app;
    const secret = await this.#deps.secrets.resolveHmac(clientSecretReference, {
      kind: "exact",
      expectedReference: clientSecretReference,
    });
    if (
      typeof secret !== "string" ||
      !/^[\x21-\x7e]{16,4096}$/u.test(secret) ||
      secret.startsWith("secret://")
    )
      throw failure("EXCHANGE");
    return `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;
  }

  async #exchange(code: string) {
    try {
      const { redirectUri, scopes } = this.#app;
      const result = await this.#post(
        "oauth.v2.access",
        () => this.#clientAuthorization(),
        new URLSearchParams({ code, redirect_uri: redirectUri }),
      );
      const grant = grantSchema.parse(result);
      const granted = grant.scope.split(",");
      if (
        granted.length !== scopes.length ||
        !scopes.every((scope) => granted.includes(scope))
      )
        throw failure("EXCHANGE");
      return grant;
    } catch {
      throw failure("EXCHANGE");
    }
  }

  async #verify(workspace: Identity, token: string) {
    try {
      const result = authTest.parse(
        await this.#post(
          "auth.test",
          () => `Bearer ${token}`,
          new URLSearchParams(),
        ),
      );
      if (
        result.team_id !== workspace.teamId ||
        result.user_id !== workspace.botUserId
      )
        throw failure("IDENTITY");
    } catch {
      throw failure("IDENTITY");
    }
  }

  // Authorization codes are single-use. Never retry an ambiguous exchange.
  async #post(
    method: "oauth.v2.access" | "auth.test",
    authorization: () => string | Promise<string>,
    body: URLSearchParams,
  ): Promise<unknown> {
    const endpoint = new URL(`/api/${method}`, AUTHORIZE_URL);
    await assertPublicProviderEndpoint(endpoint, this.#deps.resolveDns);
    const response = await fetchWithPool(
      endpoint,
      {
        method: "POST",
        headers: {
          authorization: await authorization(),
          accept: "application/json",
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      },
      getSharedOutboundHttpPool("slack-api"),
      this.#deps.fetchImpl,
    );
    if (
      !response.ok ||
      response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase() !== "application/json"
    ) {
      cancelResponseBody(response);
      throw failure("EXCHANGE");
    }
    const bytes = await readBoundedBytes(response, 64 * 1024, () =>
      failure("EXCHANGE"),
    );
    return JSON.parse(UTF8_FATAL_DECODER.decode(bytes));
  }
}
