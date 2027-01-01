import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  createXOAuth,
  sameXOAuthScopes,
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
import {
  region,
  regionAllowed,
} from "../../../packages/connectors/src/tiktok/authorization.js";
import { BILLING_COUNTRIES } from "../../../packages/core/src/billing.js";
import type { SecretResolver } from "./secrets.js";
import {
  subscriptionAuthority,
  subscriptionRow,
  subscriptionScope,
} from "./channel-subscriptions.js";
import { xId } from "../../../packages/connectors/src/x/activity.js";

const uuid = z.uuid().lowercase();
const connection = z.strictObject({
  tenantId: uuid,
  connectionId: uuid,
  version: z.int().min(2),
});
const stage = connection.extend({
  provider: z.enum(["x", "tiktok"]),
  channelType: z.enum(["X", "TIKTOK"]),
  state: z.literal("PROVISIONING"),
  actorId: uuid,
});
export const pinned = stage.extend({
  revisionId: z.string().regex(/^[a-f0-9]{64}$/u),
});
const registration = connection.extend({
  enabled: z.boolean(),
  rotationId: uuid,
  accountApprovalId: uuid.optional(),
  redirectUri: z.string(),
});
const x = registration.extend({
  provider: z.literal("x"),
  appId: xId.optional(),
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
const approval = connection.extend({
  approvalId: uuid,
  revisionId: pinned.shape.revisionId,
  validFromMs: z.int().positive(),
  expiresAtMs: z.int().positive(),
  revoked: z.boolean(),
  consentVerified: z.boolean(),
});
const account = z.discriminatedUnion("provider", [
  approval.extend({
    provider: z.literal("x"),
    accountId: xOAuthGrant.shape.accountId.unwrap(),
    scopes: xOAuthGrant.shape.scopes,
    appEntitled: z.boolean(),
    meteredApproved: z.boolean(),
  }),
  approval.extend({
    provider: z.literal("tiktok"),
    businessId: tikTokOAuthApp.shape.businessId.unwrap(),
    ...region.shape,
    signupCountry: z.enum(BILLING_COUNTRIES),
    consentedScope: subscriptionScope.optional(),
    hasAdvancedAccess: z.boolean().optional(),
  }),
]);
const file = z.strictObject({
  schemaVersion: z.literal(1),
  apps: z.array(z.discriminatedUnion("provider", [x, tiktok])),
  accounts: z.array(account).default([]),
  subscriptions: z.array(subscriptionRow).default([]),
});
type Row = z.infer<typeof x> | z.infer<typeof tiktok>;
export type Entry = {
  row: Row;
  revisionId: string;
  reference?: string;
  account?: z.infer<typeof account>;
  subscription?: z.infer<typeof subscriptionRow>;
};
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

function key({
  tenantId,
  connectionId,
}: Pick<Stage, "tenantId" | "connectionId">) {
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
  try {
    return /secret:\/\//iu.test(decodeURIComponent(value));
  } catch {
    return unavailable();
  }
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
  for (const [i, proof] of data.accounts.entries()) {
    const entry = entries.get(key(proof));
    if (!entry || entry.account || proof.validFromMs >= proof.expiresAtMs)
      throw new Error(`CHANNEL_OAUTH_APPS_FILE invalid at accounts.${i}`);
    entry.account = proof;
  }
  const routes = new Set<string>();
  for (const [i, proof] of data.subscriptions.entries()) {
    const entry = entries.get(key(proof));
    if (!entry || entry.subscription || routes.has(proof.routeTokenHash))
      throw new Error(`CHANNEL_OAUTH_APPS_FILE invalid at subscriptions.${i}`);
    routes.add(proof.routeTokenHash);
    entry.subscription = proof;
  }
  return entries;
}

function xGrant(row: z.infer<typeof x>, revisionId: string) {
  return {
    tenantId: row.tenantId,
    connectionId: row.connectionId,
    revision: revisionId,
    clientId: row.clientId,
    mode: row.mode,
    scopes: row.verifiedScopes,
    accountId: row.accountId ?? undefined,
  };
}

function projection({ row, revisionId }: Entry) {
  if (row.provider === "x")
    return {
      provider: row.provider,
      revisionId,
      configHash: xOAuthConfigHash(xGrant(row, revisionId), row.redirectUri),
    };
  const { provider, appId, authorizationUrl, redirectUri, businessId } = row;
  return {
    provider,
    revisionId,
    appId,
    authorizationUrl,
    redirectUri,
    businessId,
  };
}

// Verified sign-up country only. Unknown countries fail schema validation.
// Include EEA outermost regions with separately assigned ISO country codes.
const excluded = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IS IE IT LV LI LT LU MT NL NO PL PT RO SK SI ES SE GB CH AX GF GP MQ YT RE MF".split(
    " ",
  ),
);

function verifiedAccount(
  { row, revisionId, account: proof }: Entry,
  now: number,
  linkedId?: string,
) {
  if (
    !proof ||
    !Number.isSafeInteger(now) ||
    proof.revoked ||
    !proof.consentVerified ||
    now < proof.validFromMs ||
    now >= proof.expiresAtMs ||
    proof.version !== row.version ||
    proof.revisionId !== revisionId ||
    proof.approvalId !== row.accountApprovalId
  )
    return unavailable();
  if (row.provider === "x" && proof.provider === "x") {
    if (
      !proof.appEntitled ||
      !proof.meteredApproved ||
      (linkedId !== undefined && linkedId !== proof.accountId) ||
      (row.accountId !== null && row.accountId !== proof.accountId) ||
      !sameXOAuthScopes(row.verifiedScopes, proof.scopes)
    )
      return unavailable();
  } else if (row.provider === "tiktok" && proof.provider === "tiktok") {
    if (
      (row.businessId !== null && row.businessId !== proof.businessId) ||
      (linkedId !== undefined && linkedId !== proof.businessId) ||
      containsReference(proof.businessId) ||
      excluded.has(proof.signupCountry) ||
      (proof.signupCountry === "US") !== (proof.signupRegion === "US") ||
      !regionAllowed(proof)
    )
      return unavailable();
  } else return unavailable();
  return {
    approvalId: proof.approvalId,
    expiresAtMs: proof.expiresAtMs,
    registrationVersion: row.version,
  };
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
async function secret(
  entry: Entry,
  deps: Dependencies,
  check: () => Promise<void>,
) {
  const { reference } = entry;
  if (!reference) return unavailable();
  await check();
  const result = await deps.secrets.resolve(
    reference,
    {
      kind: "exact",
      expectedReference: reference,
    },
    { bypassCache: true },
  );
  // A stage can be superseded during the sidecar round trip.
  await check();
  return parse(sidecarValue, result).value;
}

/** Server only. Bind afresh per operation. Never pass a request as a receipt. */
export function loadChannelOAuthApps(
  path = process.env.CHANNEL_OAUTH_APPS_FILE,
  publicWebhookBaseUrl = process.env.PUBLIC_WEBHOOK_BASE_URL,
) {
  const entries = path ? read(path) : new Map<string, Entry>();

  function lookup(receipt: Stage) {
    const entry = path && read(path).get(key(receipt));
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

  function protect(deps: Dependencies) {
    const { scope, entry } = bind(deps.scope);
    const now = deps.now ?? Date.now;
    async function check(linkedId?: string) {
      try {
        const current = parse(pinned, await deps.authorize());
        if (!isDeepStrictEqual(scope, current)) unavailable();
        const live = bind(scope).entry;
        // A freshly enabled or replaced approval cannot finish an older operation.
        if (!isDeepStrictEqual(live.account, entry.account)) unavailable();
        verifiedAccount(live, now(), linkedId);
      } catch {
        unavailable();
      }
    }
    return { scope, entry, check };
  }

  return Object.freeze({
    ...subscriptionAuthority(
      publicWebhookBaseUrl,
      pinned,
      (target, linkedId) => {
        const entry = path && read(path).get(key(target));
        if (!entry || !approved(entry.row)) return unavailable();
        verifiedAccount(entry, Date.now(), linkedId);
        return entry;
      },
    ),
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
    attemptRegistration(receipt: Stage) {
      const entry = lookup(parse(stage, receipt));
      verifiedAccount(entry, Date.now());
      return projection(entry);
    },
    // Recheck inside the caller's transaction after locking the receipt.
    accountProof(scope: Scope, linkedId: string) {
      if (!linkedId) return unavailable();
      return verifiedAccount(bind(scope).entry, Date.now(), linkedId);
    },
    x(
      deps: Dependencies & {
        store: Pick<XOAuthStore, "create" | "consume" | "commit">;
      },
    ) {
      const { scope, entry, check } = protect(deps);
      const { row } = entry;
      if (row.provider !== "x") return unavailable();
      const { tenantId, connectionId, actorId: userId } = scope;
      const actor = { tenantId, connectionId, userId };
      const grant = xGrant(row, scope.revisionId);
      const store: XOAuthStore = {
        async loadApp(binding) {
          if (
            binding.tenantId !== tenantId ||
            binding.connectionId !== connectionId
          )
            return unavailable();
          if (row.mode === "public") {
            await check();
            return grant;
          }
          return { ...grant, clientSecret: await secret(entry, deps, check) };
        },
        async create(attempt) {
          await check();
          return deps.store.create(attempt);
        },
        async consume(request) {
          await check();
          const attempt = await deps.store.consume(request);
          // The protocol checks this after loadApp. Reject stale state before
          // even resolving the confidential client secret.
          return attempt?.configHash ===
            xOAuthConfigHash(grant, row.redirectUri)
            ? attempt
            : null;
        },
        async commit(proof, credentials) {
          await check(credentials.accountId);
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
      const { scope, entry, check } = protect(deps);
      const { row } = entry;
      if (row.provider !== "tiktok") return unavailable();
      const { tenantId, connectionId, actorId, revisionId } = scope;
      const context = { tenantId, connectionId, actorId };
      const { appId, businessId, authorizationUrl, redirectUri } = row;
      const lifecycle: TikTokOAuthLifecycle = {
        async loadApp(input) {
          if (!isDeepStrictEqual(input, context)) return unavailable();
          await check();
          return {
            ...context,
            approved: true,
            appId,
            revisionId,
            authorizationUrl,
            businessId,
          };
        },
        async issueState(binding, ttl) {
          await check();
          return deps.lifecycle.issueState(binding, ttl);
        },
        async consumeState(binding, state) {
          await check();
          return deps.lifecycle.consumeState(binding, state);
        },
        async allowsBusiness(account) {
          await check(account.businessId);
          return deps.lifecycle.allowsBusiness(account);
        },
        async acceptGrant(account, grant, claim) {
          await check(account.businessId);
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
            clientSecret: await secret(entry, deps, check),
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
