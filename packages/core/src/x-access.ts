import { z } from "zod";

const scope = z.enum([
  "users.read",
  "tweet.read",
  "tweet.write",
  "dm.read",
  "dm.write",
  "media",
  "offline.access",
]);
export const xOAuthScopes = z
  .array(scope)
  .max(scope.options.length)
  .refine(
    (values) =>
      new Set(values).size === values.length &&
      values.includes("users.read") &&
      values.includes("tweet.read") &&
      (!values.includes("dm.write") || values.includes("dm.read")),
  );

export const xEventType = z.enum([
  "dm.received",
  "post.mention.create",
  "post.reply.create",
]);
export const subscribedEventTypes = z
  .array(xEventType)
  .min(1)
  .max(xEventType.options.length)
  .refine((types) => new Set(types).size === types.length)
  .optional();

// Only an explicit legacy binding can omit the XAA subscription list.
export const xSubscription = z.discriminatedUnion("model", [
  z.strictObject({ model: z.literal("AAA") }),
  z.strictObject({
    model: z.literal("XAA"),
    events: subscribedEventTypes.unwrap().transform((events) => events.sort()),
  }),
]);

export const xApproval = z.strictObject({
  meteredApproved: z.literal(true),
  subscriptionVerified: z.literal(true),
  scopes: xOAuthScopes,
});
export const xApprovedEvidence = xApproval
  .extend({ subscription: xSubscription })
  .refine(
    ({ scopes, subscription }) =>
      subscription.model === "AAA" ||
      !subscription.events.includes("dm.received") ||
      scopes.includes("dm.read"),
  );
