import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import { z } from "zod";
import {
  providerCapabilities,
  xApprovedCapabilities,
} from "../../../packages/core/src/messaging-providers.js";
import { xEventType } from "../../../packages/core/src/x-access.js";
import { binding as tikTokBinding } from "../../../packages/connectors/src/tiktok/reply.js";
import type { XInboundOptions } from "../../../packages/connectors/src/x/runtime.js";
import { xId } from "../../../packages/connectors/src/x/activity.js";
import {
  sameXOAuthScopes,
  xOAuthBoundGrant,
} from "../../../packages/connectors/src/x/oauth.js";
import {
  messagingScope,
  region,
  resolvedSecret,
} from "../../../packages/connectors/src/tiktok/authorization.js";
import { tikTokOAuthApp } from "../../../packages/connectors/src/tiktok/oauth.js";
import type { Entry, pinned } from "./channel-oauth-apps.js";
import type { SecretResolver } from "./secrets.js";

const uuid = z.uuid().lowercase();
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const instant = z.int().positive();
const version = z.string().regex(/^[1-9]\d{0,18}$/u);
const activeRoute = z.strictObject({
  connectionVersion: version,
  revisionId: uuid,
  routeId: uuid,
  routeVersion: version,
});
const owner = {
  tenantId: uuid,
  connectionId: uuid,
};
const registration = {
  registrationVersion: instant.min(2),
  registrationDigest: digest,
  approvalId: uuid,
};
const ownership = {
  routeTokenHash: digest,
  claimId: uuid,
};
const appId = tikTokOAuthApp.shape.appId.regex(/^[1-9][0-9]*$/u);
const businessId = tikTokOAuthApp.shape.businessId.unwrap();
export const subscriptionScope = messagingScope.transform((s) =>
  s.split(",").sort().join(","),
);
const attestation = z.strictObject({
  ...owner,
  ...registration,
  ...ownership,
  webhookBaseUrl: z.url({ protocol: /^https$/u }).refine((value) => {
    const url = new URL(value);
    return value === url.origin || value === url.origin + "/";
  }),
  verifiedAtMs: instant,
  expiresAtMs: instant,
  revoked: z.boolean(),
  signingKeySha256: digest,
  // Added by the authority after publication. Never promote a staged proof
  // to a runtime proof merely because an adapter or connection says ACTIVE.
  active: activeRoute.optional(),
});

export const subscriptionRow = z.discriminatedUnion("provider", [
  attestation.extend({
    provider: z.literal("x"),
    appId: xId,
    accountId: xId,
    signingKind: z.literal("oauth2"),
    model: z.literal("XAA"),
    webhookId: xId,
    events: z
      .array(
        z.strictObject({
          subscriptionId: xId,
          eventType: xEventType,
          webhookId: xId,
          userId: xId,
        }),
      )
      .min(1)
      .max(xEventType.options.length),
  }),
  attestation.extend({
    provider: z.literal("tiktok"),
    appId,
    businessId,
    level: z.literal("APP"),
    eventType: z.literal("DIRECT_MESSAGE"),
  }),
]);

const slot = z.uuidv4().lowercase();
const grant = z.strictObject({
  ...registration,
  primaryId: slot,
  expiresAtMs: instant,
});
const oauth = z.discriminatedUnion("provider", [
  grant.extend({
    ...xOAuthBoundGrant.omit({
      tenantId: true,
      connectionId: true,
      revision: true,
    }).shape,
    provider: z.literal("x"),
    scopes: z.array(z.string()).pipe(xOAuthBoundGrant.shape.scopes),
    refreshId: slot.optional(),
  }),
  grant.extend({
    provider: z.literal("tiktok"),
    appId,
    businessId,
    scope: subscriptionScope,
    hasAdvancedAccess: z.literal(true),
    refreshId: slot,
    refreshTokenExpiresAtMs: instant,
  }),
]);
const common = z.strictObject({ ...ownership, oauth });
const active = common.extend({
  context: activeRoute.extend({
    ...owner,
    // The route inspector serves all providers. Verify against the registration below.
    provider: z.string(),
    channelType: z.string(),
  }),
  subscriptionDigest: digest,
});
export { active as activeSubscription };
export const channelRevision = active.omit({ context: true });
export const dispatchBinding = active.shape.context.omit({
  routeId: true,
  routeVersion: true,
});
type Active = z.input<typeof active>;
/** Project the runtime binding independently on both sides of the key read. */
export function xSubscriptionBinding(
  context: Active["context"],
  grant: Extract<z.infer<typeof oauth>, { provider: "x" }>,
  proof: Pick<
    XInboundOptions["binding"],
    "appId" | "signingKind" | "subscription"
  >,
): XInboundOptions["binding"] {
  const { tenantId, connectionId } = context;
  const { clientId, accountId, mode, scopes, primaryId: revision } = grant;
  return {
    ...activeRoute.strip().parse(context),
    provider: "x",
    channelType: "X",
    grant: {
      tenantId,
      connectionId,
      clientId,
      accountId,
      mode,
      scopes,
      revision,
    },
    appId: proof.appId,
    signingKind: proof.signingKind,
    subscription: proof.subscription,
  };
}

type SigningDependencies = {
  expected: Active;
  /** Independently inspect the locked route, revision, grant and confirmed claim. */
  authorize(): Promise<Active | null>;
  secrets: SecretResolver;
  signal: AbortSignal;
};

const unavailable = () => new Error("Channel subscription unavailable");
function check(value: unknown): asserts value {
  if (!value) throw unavailable();
}

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

// The provider may sign with its app secret. Only an independently verified
// webhook slot is eligible, never the OAuth resolver or a supplied reference.
function signingReference(row: z.infer<typeof subscriptionRow>) {
  const { tenantId, connectionId, provider } = row;
  const slot = hash(
    JSON.stringify([
      row.registrationDigest,
      row.webhookBaseUrl,
      row.routeTokenHash,
      row.signingKeySha256,
    ]),
  );
  return `secret://${tenantId}/connections/${connectionId}/${provider}/webhook/${slot}`;
}

export function subscriptionAuthority(
  deployment: string | undefined,
  receipt: typeof pinned,
  lookup: (
    target: z.infer<typeof receipt> | z.infer<typeof dispatchBinding>,
    linkedId: string,
  ) => Entry,
) {
  const input = z.union([common.extend({ scope: receipt }), active]);
  function verify(request: z.input<typeof input>) {
    const current = input.parse(request);
    const { oauth } = current;
    const target = "scope" in current ? current.scope : current.context;
    const linked = oauth.provider === "x" ? oauth.accountId : oauth.businessId;
    return verified(current, lookup(target, linked));
  }
  function verified(current: z.infer<typeof input>, entry: Entry) {
    const { oauth, routeTokenHash, claimId } = current;
    const target = "scope" in current ? current.scope : current.context;
    const { row, revisionId, account, subscription } = entry;
    check(account && subscription);
    const { active: binding, ...proof } = subscription;
    // Pin all evidence (including each provider subscription ID), independent
    // of the capability projection and the later active route UUIDs.
    const subscriptionDigest = hash(JSON.stringify([proof, account]));
    const now = Date.now();
    check(
      Number.isSafeInteger(now) &&
        target.provider === row.provider &&
        target.channelType === row.provider.toUpperCase() &&
        deployment === proof.webhookBaseUrl &&
        proof.routeTokenHash === routeTokenHash &&
        proof.claimId === claimId &&
        proof.registrationDigest === revisionId &&
        oauth.registrationDigest === revisionId &&
        proof.registrationVersion === row.version &&
        oauth.registrationVersion === row.version &&
        proof.approvalId === account.approvalId &&
        oauth.approvalId === account.approvalId &&
        !proof.revoked &&
        account.validFromMs <= proof.verifiedAtMs &&
        proof.verifiedAtMs <= now &&
        oauth.primaryId !== oauth.refreshId,
    );
    if ("scope" in current) {
      check(
        !binding &&
          current.scope.version === row.version &&
          current.scope.revisionId === revisionId,
      );
    } else {
      const { revisionId, connectionVersion } = current.context;
      check(
        current.subscriptionDigest === subscriptionDigest &&
          equal(binding, activeRoute.strip().parse(current.context)) &&
          BigInt(connectionVersion) > BigInt(row.version) &&
          oauth.primaryId !== revisionId &&
          oauth.refreshId !== revisionId,
      );
    }
    const expiresAtMs = Math.min(
      account.expiresAtMs,
      proof.expiresAtMs,
      oauth.expiresAtMs,
      oauth.provider === "tiktok" ? oauth.refreshTokenExpiresAtMs : Infinity,
    );
    check(now < expiresAtMs);
    const result = { subscriptionDigest, expiresAtMs, appId: proof.appId };
    if (
      row.provider === "x" &&
      proof.provider === "x" &&
      oauth.provider === "x"
    ) {
      check(
        row.appId === proof.appId &&
          oauth.accountId === proof.accountId &&
          row.mode === "confidential" &&
          row.mode === oauth.mode &&
          row.clientId === oauth.clientId &&
          sameXOAuthScopes(row.verifiedScopes, oauth.scopes) &&
          oauth.scopes.includes("offline.access") ===
            Boolean(oauth.refreshId) &&
          proof.events.every(
            (e) =>
              e.webhookId === proof.webhookId && e.userId === proof.accountId,
          ) &&
          new Set(proof.events.map((e) => e.subscriptionId)).size ===
            proof.events.length,
      );
      const subscription = {
        model: proof.model,
        events: proof.events.map((e) => e.eventType).sort(),
      };
      const capabilities = xApprovedCapabilities({
        subscription,
        scopes: oauth.scopes,
        meteredApproved: true,
        subscriptionVerified: true,
      });
      const summary = {
        ...result,
        provider: proof.provider,
        signingKind: proof.signingKind,
        subscription,
        capabilities,
      };
      return { summary, subscriptionRow: proof, account };
    }
    check(
      row.provider === "tiktok" &&
        proof.provider === "tiktok" &&
        oauth.provider === "tiktok" &&
        account.provider === "tiktok" &&
        row.appId === proof.appId &&
        oauth.appId === proof.appId &&
        oauth.businessId === proof.businessId &&
        account.hasAdvancedAccess &&
        oauth.scope === account.consentedScope,
    );
    const requested = new Set(
      new URL(row.authorizationUrl).searchParams.get("scope")!.split(","),
    );
    check(oauth.scope.split(",").every((s) => requested.has(s)));
    const summary = {
      ...result,
      provider: proof.provider,
      level: proof.level,
      eventType: proof.eventType,
      capabilities: providerCapabilities.tiktok,
    };
    return { summary, subscriptionRow: proof, account };
  }

  return {
    // Dispatcher setup has no transaction access. Project the protected
    // route for capability matching only. Send must lock it independently.
    projectXDispatch(
      binding: z.input<typeof dispatchBinding>,
      configuration: unknown,
    ) {
      try {
        const target = dispatchBinding.parse(binding);
        const revision = channelRevision.parse(configuration);
        check(revision.oauth.provider === "x");
        const entry = lookup(target, revision.oauth.accountId);
        const pin = entry.subscription?.active;
        check(pin);
        const context = { ...pin, ...target };
        const proof = verified({ context, ...revision }, entry).summary;
        check(proof.provider === "x");
        return { context, proof };
      } catch {
        throw unavailable();
      }
    },
    /** Synchronous, inside the caller's authorized transaction. Repeat after waits. */
    subscriptionProof(request: z.input<typeof input>) {
      try {
        return verify(request).summary;
      } catch {
        throw unavailable();
      }
    },
    // Separate from the OAuth allowlist and limited to one authorized route.
    subscriptionReference(expected: Active) {
      try {
        return signingReference(verify(active.parse(expected)).subscriptionRow);
      } catch {
        throw unavailable();
      }
    },
    async subscriptionKey(deps: SigningDependencies) {
      try {
        const { expected, authorize, secrets, signal } = deps;
        const locked = active.parse(expected);
        async function recheck() {
          signal.throwIfAborted();
          check(equal(locked, active.parse(await authorize())));
          signal.throwIfAborted();
          return verify(locked);
        }
        const first = await recheck();
        const reference = signingReference(first.subscriptionRow);
        const { value } = z
          .strictObject({ value: resolvedSecret })
          .parse(
            await secrets.resolve(
              reference,
              { kind: "exact", expectedReference: reference },
              { bypassCache: true, signal },
            ),
          );
        const { summary, subscriptionRow, account } = await recheck();
        check(hash(value) === subscriptionRow.signingKeySha256);
        const { oauth, context } = locked;
        const { appId, expiresAtMs } = summary;
        if (summary.provider === "x" && oauth.provider === "x") {
          check(value !== oauth.clientId);
          return {
            provider: summary.provider,
            evidence: {
              binding: xSubscriptionBinding(context, oauth, summary),
              mode: "approved",
              appEntitled: true,
              meteredApproved: true,
              consentVerified: true,
              subscriptionVerified: true,
              routeVerified: true,
              expiresAt: expiresAtMs,
              signing: { kind: summary.signingKind, secret: value },
            },
          } as const;
        }
        check(
          summary.provider === "tiktok" &&
            oauth.provider === "tiktok" &&
            account.provider === "tiktok",
        );
        const binding = {
          ...tikTokBinding.required().parse({
            ...context,
            version: Number(context.connectionVersion),
            appId,
            businessId: oauth.businessId,
          }),
          provider: summary.provider,
        };
        const proof = {
          binding,
          verifiedAtMs: subscriptionRow.verifiedAtMs,
          expiresAtMs,
        };
        return {
          provider: summary.provider,
          appSecret: value,
          approval: {
            ...proof,
            value: {
              businessMessagingApproved: true,
              privacyReviewPassed: true,
            },
          },
          region: { ...proof, value: region.strip().parse(account) },
          route: {
            ...proof,
            level: summary.level,
            eventType: summary.eventType,
            owned: true,
            active: true,
          },
        } as const;
      } catch {
        throw unavailable();
      }
    },
  };
}
