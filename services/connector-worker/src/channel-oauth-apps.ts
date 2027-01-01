import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  createXOAuth,
  validateXOAuthRedirect,
  xOAuthGrant,
  xOAuthConfigHash,
  type XOAuthStore,
} from "../../../packages/connectors/src/x/oauth.js";
import {
  validateTikTokAuthorizationUrl,
  createTikTokBusinessOAuth,
  tikTokOAuthApiBaseUrl,
  tikTokOAuthApp,
  validateTikTokOAuthRedirect,
  type TikTokOAuthLifecycle,
} from "../../../packages/connectors/src/tiktok/oauth.js";
import type { SecretResolver } from "./secrets.js";

const uuid = z.uuid().lowercase();
const connection = z.strictObject({
  tenantId: uuid,
  connectionId: uuid,
  version: z.int().positive(),
});
const stage = connection.extend({
  provider: z.enum(["x", "tiktok"]),
  channelType: z.enum(["X", "TIKTOK"]),
  state: z.literal("PROVISIONING"),
  actorId: uuid,
});
const pinned = stage.extend({
  revisionId: z.string().regex(/^[a-f0-9]{64}$/u),
});
const registration = connection.extend({
  enabled: z.boolean(),
  rotationId: uuid,
  redirectUri: z.string(),
});
const x = registration.extend({
  provider: z.literal("x"),
  clientId: xOAuthGrant.shape.clientId,
  mode: xOAuthGrant.shape.mode,
  accountId: xOAuthGrant.shape.accountId.unwrap().nullable(),
  verifiedScopes: xOAuthGrant.shape.scopes,
  meteredApproved: z.boolean(),
});
const tiktok = registration.extend({
  provider: z.literal("tiktok"),
  appId: tikTokOAuthApp.shape.appId.regex(/^[1-9][0-9]*$/u),
  authorizationUrl: tikTokOAuthApp.shape.authorizationUrl,
  businessId: tikTokOAuthApp.shape.businessId,
  businessMessagingApproved: z.boolean(),
  privacyReviewPassed: z.boolean(),
  accountsApiApproved: z.boolean(),
  regionalEligibilityVerified: z.boolean(),
});
const file = z.strictObject({
  schemaVersion: z.literal(1),
  apps: z.array(z.discriminatedUnion("provider", [x, tiktok])),
});
type Row = z.infer<typeof x> | z.infer<typeof tiktok>;
type Entry = { row: Row; revisionId: string; reference?: string };
type Stage = z.infer<typeof stage>;
type Scope = Readonly<z.infer<typeof pinned>>;
type Dependencies = {
  scope: Scope;
  /** Reauthorize the receipt and derive the app digest from current approved rows. */
  authorize(): Promise<Scope | null>;
  secrets: SecretResolver;
  fetchImpl?: typeof fetch;
  now?: () => number;
};
type TikTokBinding = Parameters<TikTokOAuthLifecycle["credentials"]>[0];
type TikTokSetup = Omit<TikTokOAuthLifecycle, "loadApp" | "credentials"> & {
  claimExchange(binding: TikTokBinding): Promise<{
    binding: TikTokBinding;
    claimId: string;
  } | null>;
};

function unavailable(): never {
  throw new Error("Channel OAuth registration unavailable");
}

function key({ tenantId, connectionId }: z.infer<typeof connection>) {
  // A staged connection can have exactly one provider and current version.
  return tenantId + "/" + connectionId;
}

function approved(row: Row) {
  if (!row.enabled) return false;
  if (row.provider === "x") return row.meteredApproved;
  return (
    row.businessMessagingApproved &&
    row.privacyReviewPassed &&
    row.accountsApiApproved &&
    row.regionalEligibilityVerified
  );
}

function containsReference(value: string) {
  return /secret:\/\//iu.test(decodeURIComponent(value));
}

function read(path: string) {
  let data;
  try {
    data = file.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("CHANNEL_OAUTH_APPS_FILE invalid");
  }
  const entries = new Map<string, Entry>();
  for (const [i, row] of data.apps.entries()) {
    try {
      if (entries.has(key(row)) || containsReference(row.redirectUri))
        unavailable();
      if (row.provider === "x") validateXOAuthRedirect(row.redirectUri);
      else {
        validateTikTokOAuthRedirect(row.redirectUri);
        const link = validateTikTokAuthorizationUrl(
          row.authorizationUrl,
          row.redirectUri,
        );
        if (
          containsReference(link.searchParams.get("client_key")!) ||
          containsReference(row.businessId ?? "")
        )
          unavailable();
      }
      // Hash the validated, fixed-shape row. Even a reused rotation ID cannot
      // silently change an account, redirect, app, scope or approval in place.
      const revisionId = createHash("sha256")
        .update(JSON.stringify([data.schemaVersion, row]))
        .digest("hex");
      const reference =
        approved(row) && !(row.provider === "x" && row.mode === "public")
          ? `secret://${row.tenantId}/connections/${row.connectionId}/${row.provider}/oauth/${revisionId}/client-secret`
          : undefined;
      entries.set(key(row), { row, revisionId, reference });
    } catch {
      throw new Error(`CHANNEL_OAUTH_APPS_FILE invalid at apps.${i}`);
    }
  }
  return entries;
}

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  return result.success ? result.data : unavailable();
}

const sidecarValue = z.strictObject({
  value: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => !/secret:\/\//iu.test(value)),
});

// Only this module sees the registration and the resolved value together.
// The sidecar allowlist alone does not authorize access to another app.
async function secret(entry: Entry, deps: Dependencies, scope: Scope) {
  const { reference } = entry;
  if (!reference) return unavailable();
  await check(deps, scope);
  const result = await deps.secrets.resolve(
    reference,
    {
      kind: "exact",
      expectedReference: reference,
    },
    { bypassCache: true },
  );
  // A stage can be superseded during the sidecar round trip.
  await check(deps, scope);
  return parse(sidecarValue, result).value;
}

async function check(deps: Dependencies, scope: Scope) {
  try {
    const current = parse(pinned, await deps.authorize());
    if (!isDeepStrictEqual(scope, current)) unavailable();
  } catch {
    unavailable();
  }
}

/** Server only. Bind afresh per operation. Never pass a request as a receipt. */
export function loadChannelOAuthApps(
  path = process.env.CHANNEL_OAUTH_APPS_FILE,
) {
  const entries = path ? read(path) : new Map<string, Entry>();

  function lookup(receipt: Stage) {
    const entry = entries.get(key(receipt));
    if (
      !entry ||
      entry.row.provider !== receipt.provider ||
      receipt.channelType !== receipt.provider.toUpperCase() ||
      entry.row.version !== receipt.version ||
      !approved(entry.row)
    )
      return unavailable();
    return entry;
  }

  function bind(input: Scope) {
    const scope = parse(pinned, input);
    const entry = lookup(scope);
    if (entry.revisionId !== scope.revisionId) unavailable();
    return { scope, entry };
  }

  return Object.freeze({
    trustedExactReferences() {
      return new Set(
        [...entries.values()].flatMap(({ reference }) =>
          reference ? [reference] : [],
        ),
      );
    },
    // Pin in server-owned state, never accept this field from a setup request.
    registration(receipt: Stage) {
      const { row, revisionId } = lookup(parse(stage, receipt));
      return { provider: row.provider, revisionId };
    },
    x(
      deps: Dependencies & {
        store: Pick<XOAuthStore, "create" | "consume" | "commit">;
      },
    ) {
      const { scope, entry } = bind(deps.scope);
      const { row } = entry;
      if (row.provider !== "x") return unavailable();
      const { tenantId, connectionId, actorId: userId } = scope;
      const actor = { tenantId, connectionId, userId };
      const grant = {
        tenantId,
        connectionId,
        revision: scope.revisionId,
        clientId: row.clientId,
        mode: row.mode,
        scopes: row.verifiedScopes,
        accountId: row.accountId ?? undefined,
      };
      const store: XOAuthStore = {
        async loadApp(binding) {
          if (
            binding.tenantId !== tenantId ||
            binding.connectionId !== connectionId
          )
            return unavailable();
          if (row.mode === "public") {
            await check(deps, scope);
            return grant;
          }
          return { ...grant, clientSecret: await secret(entry, deps, scope) };
        },
        create: (attempt) => deps.store.create(attempt),
        async consume(request) {
          await check(deps, scope);
          const attempt = await deps.store.consume(request);
          // The protocol checks this after loadApp. Reject stale state before
          // even resolving the confidential client secret.
          return attempt?.configHash ===
            xOAuthConfigHash(grant, row.redirectUri)
            ? attempt
            : null;
        },
        async commit(proof, credentials) {
          await check(deps, scope);
          return deps.store.commit(proof, credentials);
        },
        claimRefresh: async () => null,
      };
      const client = createXOAuth({
        store,
        redirectUri: row.redirectUri,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
      });
      return {
        start: () => client.start(actor),
        callback: (params: URLSearchParams) => client.callback(actor, params),
      };
    },
    tiktok(deps: Dependencies & { lifecycle: TikTokSetup }) {
      const { scope, entry } = bind(deps.scope);
      const { row } = entry;
      if (row.provider !== "tiktok") return unavailable();
      const { tenantId, connectionId, actorId, revisionId } = scope;
      const context = { tenantId, connectionId, actorId };
      const { appId, businessId, authorizationUrl, redirectUri } = row;
      const lifecycle: TikTokOAuthLifecycle = {
        async loadApp(input) {
          if (!isDeepStrictEqual(input, context)) return unavailable();
          await check(deps, scope);
          return {
            ...context,
            approved: true,
            appId,
            revisionId,
            authorizationUrl,
            businessId,
          };
        },
        issueState: (binding, ttl) => deps.lifecycle.issueState(binding, ttl),
        consumeState: (binding, state) =>
          deps.lifecycle.consumeState(binding, state),
        allowsBusiness: async (account) =>
          !containsReference(account.businessId) &&
          deps.lifecycle.allowsBusiness(account),
        async acceptGrant(account, grant, claim) {
          await check(deps, scope);
          return deps.lifecycle.acceptGrant(account, grant, claim);
        },
        async credentials(binding, purpose) {
          if (purpose !== "exchange") return unavailable();
          const claim = await deps.lifecycle.claimExchange(binding);
          if (!claim || !isDeepStrictEqual(binding, claim.binding))
            return unavailable();
          const claimId = parse(tikTokOAuthApp.shape.appId, claim.claimId);
          return {
            tenantId,
            connectionId,
            appId,
            revisionId,
            businessId,
            claimId,
            clientSecret: await secret(entry, deps, scope),
          };
        },
      };
      const client = createTikTokBusinessOAuth({
        lifecycle,
        redirectUri,
        apiBaseUrl: tikTokOAuthApiBaseUrl,
        fetchImpl: deps.fetchImpl,
        now: deps.now,
      });
      return {
        begin: () => client.begin(context),
        complete: (params: URLSearchParams) => client.complete(context, params),
      };
    },
  });
}
