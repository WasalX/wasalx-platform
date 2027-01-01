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
