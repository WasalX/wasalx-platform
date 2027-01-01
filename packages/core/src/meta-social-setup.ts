import { z } from "zod";
import { metaId } from "./meta-signup.js";

export const metaSocialModes = Object.freeze({
  direct: Object.freeze({ provider: "instagram", authMode: "INSTAGRAM_LOGIN" }),
  linked: Object.freeze({ provider: "instagram", authMode: "PAGE_OAUTH" }),
  messenger: Object.freeze({ provider: "messenger", authMode: "PAGE_OAUTH" }),
});
export type MetaSocialMode =
  (typeof metaSocialModes)[keyof typeof metaSocialModes];

function mode<
  P extends MetaSocialMode["provider"],
  A extends MetaSocialMode["authMode"],
>({ provider, authMode }: { provider: P; authMode: A }) {
  return z.strictObject({
    provider: z.literal(provider),
    authMode: z.literal(authMode),
  });
}
const direct = mode(metaSocialModes.direct);
const linked = mode(metaSocialModes.linked);
const messenger = mode(metaSocialModes.messenger);
export const MetaSocialMode = z.union([direct, linked, messenger]);
export const MetaSocialSetupAvailability = z
  .array(MetaSocialMode.readonly())
  .readonly();
export type MetaSocialSetupAvailability = z.infer<
  typeof MetaSocialSetupAvailability
>;

export function isMetaSocialId(value: unknown): value is string {
  return metaId(value) && value[0] !== "0";
}
export const MetaSocialId = z.string().refine(isMetaSocialId);

// Only these fields are operator-selectable. Messenger uses the Page as its account.
export const MetaSocialSetupSelection = z.union([
  direct.extend({ accountId: MetaSocialId }),
  linked.extend({ accountId: MetaSocialId, pageId: MetaSocialId }),
  messenger.extend({ accountId: MetaSocialId }),
]);
export type MetaSocialSetupSelection = z.infer<typeof MetaSocialSetupSelection>;

// Public redirect contract shared by the issuing client and Portal. Registration
// lookup and all credential-bearing endpoints stay on the control plane.
export const MetaSocialCallbackPath = z
  .string()
  .regex(/^(?:\/[A-Za-z0-9_-]+)+\/?$/u);
export const MetaSocialGraphVersion = z
  .string()
  .regex(/^v[1-9]\d{0,2}\.\d{1,3}$/u);

const pageScopes = "pages_show_list,pages_manage_metadata";
export const metaSocialScopes = Object.freeze({
  direct:
    "instagram_business_basic,instagram_business_manage_messages,instagram_business_manage_comments",
  linked:
    pageScopes +
    ",pages_read_engagement,instagram_basic,instagram_manage_messages,instagram_manage_comments",
  messenger: pageScopes + ",pages_messaging",
});

export function metaSocialLoginEndpoint(
  mode: MetaSocialMode,
  graphVersion: string,
) {
  return mode.authMode === metaSocialModes.direct.authMode
    ? "https://www.instagram.com/oauth/authorize"
    : `https://www.facebook.com/${MetaSocialGraphVersion.parse(graphVersion)}/dialog/oauth`;
}

// Public readback only. A verified grant says nothing about delivery readiness.
export const MetaSocialHealth = z.discriminatedUnion("status", [
  z.strictObject({ status: z.enum(["UNAVAILABLE", "PROBE_FAILED"]) }),
  z.strictObject({
    status: z.literal("VERIFIED"),
    subscribed: z.boolean(),
    routeActive: z.boolean(),
    // UTC epoch seconds, through the last second of year 9999.
    expiresAt: z.int().positive().max(253_402_300_799).nullable(),
  }),
]);
export type MetaSocialHealth = z.infer<typeof MetaSocialHealth>;
