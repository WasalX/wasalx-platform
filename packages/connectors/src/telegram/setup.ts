import { createHash, randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import { assertPublicProviderEndpoint } from "../provider-endpoint-policy.js";
import { ProviderError } from "../types.js";
import { TelegramAdapter, type TelegramConfig } from "./index.js";

const scopeSchema = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
});
type Scope = z.infer<typeof scopeSchema>;
const botId = z.string().regex(/^[1-9][0-9]{0,15}$/u);
const token = z
  .string()
  .min(16)
  .max(4096)
  .regex(/^[1-9][0-9]{0,15}:[A-Za-z0-9_-]+$/u);
const credential = z.strictObject({
  accessToken: token,
  hmacKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
});
const installation = z.strictObject({
  botId,
  secretReference: z.string().max(512),
});
export {
  installation as TelegramInstallationSchema,
  credential as TelegramCredentialSchema,
};
export type TelegramInstallation = z.infer<typeof installation>;
const claimRequest = scopeSchema.extend(installation.shape).extend({
  operation: z.enum(["register", "health", "revoke"]),
});
const routeToken = z.string().regex(/^[A-Za-z0-9_-]{32,256}$/u);
const routeTokenHash = z.string().regex(/^[a-f0-9]{64}$/u);
const claimSchema = z.discriminatedUnion("operation", [
  claimRequest.extend({
    operation: z.literal("register"),
    routeToken,
    previousRouteTokenHash: routeTokenHash.optional(),
  }),
  claimRequest.extend({
    operation: z.enum(["health", "revoke"]),
    routeTokenHash,
  }),
]);
type ClaimRequest = z.infer<typeof claimRequest>;
type Claim = z.infer<typeof claimSchema>;
type Transport = Pick<TelegramConfig, "fetchImpl" | "resolveDns" | "timeoutMs">;

export type TelegramStageDependencies = Transport & {
  /** Bind to the authorized reservation and recheck ownership after getMe.
   * The server owns reference allocation, cleanup and subsequent adoption. */
  stageCredentials(
    owner: Readonly<Scope & { botId: string }>,
    material: { readonly primary: Readonly<z.infer<typeof credential>> },
  ): Promise<{ stageId: string }>;
};

export type TelegramSetupDependencies = Transport & {
  /** Server configuration only. No URL or route token is accepted from the installer. */
  webhookOrigin: string;
  /** Persist the authorized draft reference before writing, so shared cleanup
   * can recover an interrupted stage. Never replace an existing reservation. */
  reserveStage(
    candidate: Readonly<Scope & TelegramInstallation>,
  ): Promise<boolean>;
  provisioning: {
    storeRoutingCredential(
      reference: string,
      value: z.infer<typeof credential>,
    ): Promise<void>;
    deleteSecret(reference: string): Promise<void>;
  };
  secrets: {
    resolveRoutingCredential(
      reference: string,
      owner: { kind: "exact"; expectedReference: string },
    ): Promise<unknown>;
  };
  /**
   * Shared connection lifecycle must serialize by global Telegram bot ID, verify
   * the authorized revision and hold its claim until work finishes. Supply only
   * the digest for health/revoke. Registration needs the one-time issued token
   * and, only for rotation, the previous owned route's digest.
   * Retain both revisions for reconciliation on an uncertain mutation outcome.
   */
  withBotClaim(
    request: Readonly<ClaimRequest>,
    work: (claim: Claim) => Promise<void>,
  ): Promise<void>;
};

const unixTime = z.int().positive().max(8_640_000_000_000);
const webhookInfo = z.object({
  url: z.string().max(4096),
  has_custom_certificate: z.boolean(),
  pending_update_count: z.int().nonnegative(),
  last_error_date: unixTime.optional(),
  last_synchronization_error_date: unixTime.optional(),
});
const identity = z.object({ id: z.int().positive(), is_bot: z.literal(true) });

class SetupError extends ProviderError {
  constructor(reason: string, outcomeKnown = true) {
    super(
      "Telegram bot setup failed",
      false,
      `TELEGRAM_${reason}`,
      undefined,
      outcomeKnown,
    );
  }
}

function validate<T>(schema: z.ZodType<T>, value: unknown, reason: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new SetupError(reason);
  return result.data;
}

function referencePrefix(scope: Scope) {
  return `secret://${scope.tenantId}/connections/${scope.connectionId}/telegram/`;
}

function publicOrigin(value: string) {
  try {
    const url = new URL(value);
    if (
      url.protocol === "https:" &&
      (value === url.origin || value === url.origin + "/") &&
      ["", "80", "88", "8443"].includes(url.port)
    )
      return url;
  } catch {
    // Never propagate URL parsing errors containing the input.
  }
  throw new SetupError("INVALID_ORIGIN");
}

// Internal client only. No unguarded setWebhook(connectionId, arbitraryUrl)
// entry point on the runtime messaging adapter.
class SetupClient extends TelegramAdapter {
  private readonly binding;
  constructor(
    scope: Scope,
    value: z.infer<typeof credential>,
    transport: Transport,
  ) {
    const binding = {
      ...scope,
      botToken: value.accessToken,
      webhookSecretToken: value.hmacKey,
    };
    super({
      fetchImpl: transport.fetchImpl,
      resolveDns: transport.resolveDns,
      timeoutMs: transport.timeoutMs,
      connectionContextFor: () => scope,
      credentialsFor: () => binding,
    });
    this.binding = binding;
  }

  async verifyIdentity() {
    const user = validate(
      identity,
      await this.api("getMe", {}, false, this.binding),
      "INVALID_IDENTITY",
    );
    if (!this.binding.botToken.startsWith(`${user.id}:`))
      throw new SetupError("INVALID_IDENTITY");
    return String(user.id);
  }

  async info() {
    return validate(
      webhookInfo,
      await this.api("getWebhookInfo", {}, false, this.binding),
      "INVALID_WEBHOOK_INFO",
    );
  }

  async register(url: string) {
    await this.api<true>(
      "setWebhook",
      {
        url,
        secret_token: this.binding.webhookSecretToken,
        drop_pending_updates: false,
        allowed_updates: ["message", "edited_message", "callback_query"],
      },
      true,
      this.binding,
    );
  }

  async revoke() {
    await this.api<true>(
      "deleteWebhook",
      { drop_pending_updates: false },
      true,
      this.binding,
    );
  }
}

function routeStatus(url: string, prefix: string, claim: Claim) {
  if (url === "") return "UNSET";
  // Compare the exact configured origin and path before hashing. URL parsing
  // would normalize alternate paths that must never authorize a mutation.
  if (!url.startsWith(prefix)) return "OTHER";
  const observed = routeToken.safeParse(url.slice(prefix.length));
  if (!observed.success) return "OTHER";
  const digest = createHash("sha256").update(observed.data).digest("hex");
  const owned =
    claim.operation === "register"
      ? observed.data === claim.routeToken ||
        digest === claim.previousRouteTokenHash
      : digest === claim.routeTokenHash;
  return owned ? "MATCH" : "OTHER";
}

function diagnostics(
  info: z.infer<typeof webhookInfo>,
  route: ReturnType<typeof routeStatus>,
) {
  return {
    route,
    pendingUpdates: info.pending_update_count,
    lastDeliveryErrorAt: info.last_error_date
      ? new Date(info.last_error_date * 1000).toISOString()
      : null,
    lastSyncErrorAt: info.last_synchronization_error_date
      ? new Date(info.last_synchronization_error_date * 1000).toISOString()
      : null,
  } as const;
}

async function verifiedBot(
  transport: Transport,
  context: Scope,
  botToken: string,
) {
  const scope = validate(scopeSchema, context, "INVALID_SCOPE");
  const value = {
    accessToken: validate(token, botToken, "INVALID_TOKEN"),
    hmacKey: randomBytes(32).toString("base64url"),
  };
  const client = new SetupClient(scope, value, transport);
  const id = await client.verifyIdentity().catch(() => {
    throw new SetupError("IDENTITY_UNVERIFIED");
  });
  return { scope, value, id };
}

// Keep plain data properties for the credential writer, outside JSON, spread
// and ordinary diagnostic output. Only named server-side reads see the values.
function serverOnly<T extends object>(value: T): Readonly<T> {
  for (const key of Object.keys(value))
    Object.defineProperty(value, key, { enumerable: false });
  return Object.freeze(value);
}

/** Server-only handoff for a reserved messaging connection. */
export async function stageTelegramBot(
  deps: TelegramStageDependencies,
  context: Scope,
  botToken: string,
) {
  const { scope, value, id } = await verifiedBot(deps, context, botToken);
  try {
    const receipt = await deps.stageCredentials(
      serverOnly({ ...scope, botId: id }),
      Object.freeze({ primary: serverOnly(value) }),
    );
    // Require exactly one own data property, including non-enumerable keys.
    if (
      Object.getPrototypeOf(receipt) !== Object.prototype ||
      Reflect.ownKeys(receipt).length !== 1
    )
      throw new SetupError("STAGING_UNCONFIRMED", false);
    const stageId = z
      .uuidv4()
      .parse(Object.getOwnPropertyDescriptor(receipt, "stageId")?.value);
    return serverOnly({ stageId, botId: id });
  } catch {
    // A lost or invalid receipt may follow a committed write. Never replay it.
    throw new SetupError("STAGING_UNCONFIRMED", false);
  }
}

/** Provider operations only. The shared lifecycle owns activation, retirement and cleanup. */
export class TelegramBotSetup {
  private readonly bot: ClaimedBot;
  constructor(private readonly deps: TelegramSetupDependencies) {
    this.bot = new ClaimedBot(deps);
  }

  async stage(context: Scope, botToken: string): Promise<TelegramInstallation> {
    const { scope, value, id } = await verifiedBot(
      this.deps,
      context,
      botToken,
    );
    const secretReference = referencePrefix(scope) + randomUUID();
    const candidate = Object.freeze({ ...scope, botId: id, secretReference });
    try {
      if ((await this.deps.reserveStage(candidate)) !== true)
        throw new SetupError("RESERVATION_FAILED");
    } catch {
      throw new SetupError("RESERVATION_FAILED");
    }
    try {
      await this.deps.provisioning.storeRoutingCredential(
        secretReference,
        value,
      );
    } catch {
      // The write may have committed before the sidecar response was lost.
      try {
        await this.deps.provisioning.deleteSecret(secretReference);
      } catch {
        throw new SetupError("STAGING_CLEANUP_FAILED", false);
      }
      throw new SetupError("STAGING_FAILED");
    }
    return { botId: id, secretReference };
  }

  async register(scope: Scope, staged: TelegramInstallation) {
    await this.bot.run(scope, staged, "register");
    return { registered: true } as const;
  }

  async health(scope: Scope, staged: TelegramInstallation) {
    return this.bot.run(scope, staged, "health");
  }

  async revoke(scope: Scope, staged: TelegramInstallation) {
    await this.bot.run(scope, staged, "revoke");
    return { revoked: true } as const;
  }
}

/** Runtime probes use the same claim and transport without provisioning privileges. */
type HealthDependencies = Transport &
  Pick<TelegramSetupDependencies, "webhookOrigin" | "secrets" | "withBotClaim">;

export function telegramBotHealth(
  deps: HealthDependencies,
  scope: Scope,
  staged: TelegramInstallation,
) {
  return new ClaimedBot(deps).run(scope, staged, "health");
}

class ClaimedBot {
  private readonly origin: URL;
  constructor(private readonly deps: HealthDependencies) {
    this.origin = publicOrigin(deps.webhookOrigin);
  }

  async run(
    context: Scope,
    input: TelegramInstallation,
    operation: ClaimRequest["operation"],
  ) {
    const scope = validate(scopeSchema, context, "INVALID_SCOPE");
    const staged = validate(installation, input, "INVALID_INSTALLATION");
    const prefix = referencePrefix(scope);
    const reference = staged.secretReference;
    if (
      !reference.startsWith(prefix) ||
      !z.uuidv4().safeParse(reference.slice(prefix.length)).success
    )
      throw new SetupError("INVALID_REFERENCE");
    const request = Object.freeze({ ...scope, ...staged, operation });
    let result: ReturnType<typeof diagnostics> | undefined;
    let accepting = true;
    let mutating = false;
    try {
      await this.deps.withBotClaim(request, async (raw) => {
        const claim = validate(claimSchema, raw, "CLAIM_REQUIRED");
        if (
          !accepting ||
          // The issuer hides the one-time token from enumeration, including
          // strict schemas' unknown-key checks.
          (claim.operation !== "register" && "routeToken" in raw) ||
          Object.entries(request).some(
            ([key, value]) => claim[key as keyof ClaimRequest] !== value,
          )
        )
          throw new SetupError("CLAIM_REQUIRED");
        accepting = false;
        await assertPublicProviderEndpoint(this.origin, this.deps.resolveDns);
        const value = validate(
          credential,
          await this.deps.secrets.resolveRoutingCredential(reference, {
            kind: "exact",
            expectedReference: reference,
          }),
          "INVALID_CREDENTIAL",
        );
        const client = new SetupClient(scope, value, this.deps);
        if ((await client.verifyIdentity()) !== staged.botId)
          throw new SetupError("INVALID_IDENTITY");
        const base = this.origin.origin + "/webhooks/channels/telegram/";
        const info = await client.info();
        const status = diagnostics(info, routeStatus(info.url, base, claim));
        if (claim.operation !== "health" && status.route === "OTHER")
          throw new SetupError("WEBHOOK_CONFLICT");
        if (claim.operation === "register") {
          mutating = true;
          await client.register(base + claim.routeToken);
        } else if (claim.operation === "revoke" && status.route === "MATCH") {
          mutating = true;
          await client.revoke();
        }
        result = status;
      });
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw new SetupError(
        mutating ? "WEBHOOK_UNCONFIRMED" : "SETUP_UNAVAILABLE",
        !mutating,
      );
    } finally {
      accepting = false;
    }
    if (!result) throw new SetupError("CLAIM_REQUIRED", !mutating);
    return result;
  }
}
