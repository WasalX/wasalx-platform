import { z } from "zod";
import { metaSocialModes } from "./meta-social-setup.js";
import {
  ChannelCapabilitiesSchema,
  type ChannelCapabilitiesInput,
} from "./messaging-contract.js";
import { subscribedEventTypes, xApprovedEvidence } from "./x-access.js";
export { xOAuthScopes, xSubscription } from "./x-access.js";

// Apply schema defaults before either setup or a connector uses the snapshot.
function capabilities(input: ChannelCapabilitiesInput) {
  const snapshot = ChannelCapabilitiesSchema.parse(input);
  Object.freeze(snapshot.authModes);
  return Object.freeze(snapshot);
}

export const socialDaySeconds = 86_400;
export const socialWeekSeconds = 7 * socialDaySeconds;
export const tiktokReplySeconds = 48 * 60 * 60;

function social(ig: boolean) {
  return capabilities({
    text: true,
    media: true,
    location: false,
    choices: ig ? "NONE" : "BUTTONS",
    templates: false,
    flows: false,
    reactions: ig,
    groups: false,
    direct: true,
    customerServiceWindowSeconds: socialDaySeconds,
    storyReplies: ig,
    publicComments: ig,
    publicCommentReplies: ig,
    privateReplyFromCommentWindowSeconds: ig ? socialWeekSeconds : null,
    readReceipts: true,
    deliveryReceipts: !ig,
    userInitiatedOnly: true,
    messageTags: !ig,
    authModes: Object.values(metaSocialModes)
      .filter(({ provider }) => provider === (ig ? "instagram" : "messenger"))
      .map(({ authMode }) => authMode),
  });
}

const bot = {
  text: true,
  media: true,
  threads: true,
  edits: true,
  templates: false,
  flows: false,
  groups: true,
  direct: true,
  customerServiceWindowSeconds: null,
} as const;

const noMessaging = {
  text: false,
  media: false,
  location: false,
  choices: "NONE",
  templates: false,
  flows: false,
  reactions: false,
  groups: false,
  direct: false,
  customerServiceWindowSeconds: null,
} as const;

export const providerCapabilities = Object.freeze({
  slack: capabilities({
    ...bot,
    choices: "NONE",
    deletes: true,
    location: false,
    reactions: true,
    authModes: ["OAUTH2"],
  }),
  telegram: capabilities({
    ...bot,
    choices: "BUTTONS",
    userInitiatedOnly: true,
    location: true,
    reactions: false,
    authModes: ["BOT_TOKEN"],
  }),
  instagram: social(true),
  messenger: social(false),
  tiktok: capabilities({
    text: true,
    media: true,
    location: false,
    choices: "BUTTONS",
    templates: true,
    flows: false,
    reactions: false,
    groups: false,
    direct: true,
    authModes: ["OAUTH2"],
    userInitiatedOnly: true,
    regionalAvailability: "REGIONAL_RESTRICTED",
    customerServiceWindowSeconds: tiktokReplySeconds,
  }),
  // X grants belong to a verified account, never to the tenant catalog.
  x: capabilities({ ...noMessaging, authModes: ["OAUTH2"] }),
  // Custom permissions belong to a validated definition on a revision.
  custom_http: capabilities({ ...noMessaging, authModes: ["CUSTOM_HTTP"] }),
});

function projectXCapabilities(
  events: z.infer<typeof subscribedEventTypes>,
  scopes: z.infer<typeof xApprovedEvidence>["scopes"] | "simulation",
) {
  const simulation = scopes === "simulation";
  const publicComments =
    !events || events.some((type) => type !== "dm.received");
  return Object.freeze({
    ...providerCapabilities.x,
    text: true,
    media: simulation || scopes.includes("media"),
    direct:
      (simulation || scopes.includes("dm.read")) &&
      (!events || events.includes("dm.received")),
    publicComments,
    publicCommentReplies:
      publicComments && !simulation && scopes.includes("tweet.write"),
  });
}

/** Project only after the host binds fresh approval to the revision and account. */
export function xApprovedCapabilities(
  input: z.input<typeof xApprovedEvidence>,
) {
  const { subscription, scopes } = xApprovedEvidence.parse(input);
  return projectXCapabilities(
    subscription.model === "XAA" ? subscription.events : undefined,
    scopes,
  );
}

export function xSimulationCapabilities(
  events: z.input<typeof subscribedEventTypes>,
) {
  return projectXCapabilities(subscribedEventTypes.parse(events), "simulation");
}

export const CustomChannelKind = z.enum([
  "SMS",
  "CHAT",
  "VOICE",
  "WHATSAPP",
  "SOCIAL",
]);
const provider = z.enum(
  Object.keys(providerCapabilities) as (keyof typeof providerCapabilities)[],
);
const selection = z
  .strictObject({
    provider,
    channelType: CustomChannelKind.optional(),
  })
  .refine(
    (row) =>
      (row.provider === "custom_http") === (row.channelType !== undefined),
  );
const name = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      value === value.trim() &&
      !/[\p{Cc}\p{Cf}\p{Cs}]|secret:\/\//iu.test(value),
  );
export const StageMessagingConnection = selection.safeExtend({ name });
export type MessagingStageInput = z.input<typeof StageMessagingConnection>;
export const MessagingConnectionVersion = z.strictObject({
  connectionId: z.uuid().lowercase(),
  expectedVersion: z.int().positive().lt(Number.MAX_SAFE_INTEGER),
});

export const ReserveMessagingConnection = selection.safeExtend(
  MessagingConnectionVersion.shape,
);

// The public receipt carries only the two values needed for a later handoff.
export const MessagingStageReceipt = z.strictObject({
  connectionId: ReserveMessagingConnection.shape.connectionId,
  version: ReserveMessagingConnection.shape.expectedVersion,
});

export function messagingProviderDescriptor(input: z.infer<typeof selection>) {
  const { provider, channelType } = selection.parse(input);
  return {
    provider,
    channelType: channelType ?? provider.toUpperCase(),
    capabilities: providerCapabilities[provider],
  };
}

// Shared by the Slack transport and the control API's durable attempt store.
export const messagingOAuthLifetimeMs = 10 * 60_000;
export const slackOAuthLifetimeMs = messagingOAuthLifetimeMs;
export const SlackIdentitySchema = z.strictObject({
  teamId: z.string().regex(/^T[A-Z0-9]{1,63}$/u),
  appId: z.string().regex(/^A[A-Z0-9]{1,63}$/u),
  botUserId: z.string().regex(/^[UW][A-Z0-9]{1,63}$/u),
});
export const SlackInstallContextSchema = z.strictObject({
  tenantId: z.uuid(),
  actorId: z.uuid(),
  connectionId: z.uuid(),
  previous: SlackIdentitySchema.nullable(),
});
const sha256Digest = z.string().regex(/^[a-f0-9]{64}$/u);
export const SlackOAuthAttempt = SlackInstallContextSchema.extend({
  stateHash: sha256Digest,
});
export const SlackOAuthIssue = SlackOAuthAttempt.extend({
  expiresAt: z.int().positive(),
});

// Server-only receipt. revisionId here identifies an approved app snapshot,
// independent of the connection's (still absent) active revision UUID.
const id = MessagingConnectionVersion.shape.connectionId;
export const ChannelOAuthReceipt = z
  .strictObject({
    tenantId: id,
    actorId: id,
    connectionId: id,
    state: z.literal("PROVISIONING"),
    version: z.int().min(2),
    provider: z.enum(["x", "tiktok"]),
    channelType: z.enum(["X", "TIKTOK"]),
    revisionId: sha256Digest,
  })
  .refine((row) => row.channelType === row.provider.toUpperCase());

export const ChannelOAuthRegistration = z.discriminatedUnion("provider", [
  z.strictObject({
    provider: z.literal("x"),
    revisionId: sha256Digest,
    configHash: sha256Digest,
  }),
  z.strictObject({
    provider: z.literal("tiktok"),
    revisionId: sha256Digest,
    appId: z.string().regex(/^[1-9][0-9]{0,511}$/u),
    businessId: z
      .string()
      .regex(/^[!-~]{1,512}$/u)
      .nullable(),
    authorizationUrl: z.url({ protocol: /^https$/u }).max(8192),
    redirectUri: z.url({ protocol: /^https$/u }).max(512),
  }),
]);

export type ChannelOAuthRegistrationLookup = (
  receipt: Readonly<Omit<z.infer<typeof ChannelOAuthReceipt>, "revisionId">>,
) => z.infer<typeof ChannelOAuthRegistration> | null;
