import { z } from "zod";

// https://business-api.tiktok.com/portal/docs/authorization/v1.3 (Business Messaging)
import { tikTokMessagingScope as messagingScope } from "../../../core/src/channel-oauth-refresh.js";
export { messagingScope };
export const opaque = z
  .string()
  .min(1)
  .max(4096)
  .regex(/^[!-~]+$/u);
export const resolvedSecret = opaque.refine(
  (value) => !value.toLowerCase().startsWith("secret://"),
);

export const accessTokenLifetimeSeconds = 86400;
export const approval = z.strictObject({
  businessMessagingApproved: z.literal(true),
  privacyReviewPassed: z.literal(true),
});
export const region = z.strictObject({
  ownerOver18: z.literal(true),
  signupRegion: z.enum(["US", "REST_OF_WORLD"]),
  usReviewPassed: z.boolean().optional(),
  usdsAddendumSigned: z.boolean().optional(),
});
export function regionAllowed(value: z.infer<typeof region>) {
  return (
    value.signupRegion !== "US" ||
    (value.usReviewPassed === true && value.usdsAddendumSigned === true)
  );
}
export const workerGrant = z.strictObject({
  appSecret: resolvedSecret,
  accessToken: resolvedSecret,
  scope: messagingScope,
  hasAdvancedAccess: z.literal(true),
});
