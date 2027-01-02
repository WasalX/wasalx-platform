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
const operationId = z.uuidv4().lowercase();
export const StageMessagingConnection = selection.safeExtend({
  name,
  operationId: operationId.optional(),
});
export const RecoverMessagingConnectionStage =
  StageMessagingConnection.safeExtend({ operationId });
export type MessagingStageRecoveryInput = z.input<
  typeof RecoverMessagingConnectionStage
>;

export const messagingStageRequests = {
  stage: {
    path: "/messaging/connections/stage",
    status: 201,
    schema: StageMessagingConnection,
  },
  recover: {
    path: "/messaging/connections/stage/recover",
    status: 200,
    schema: RecoverMessagingConnectionStage,
  },
} as const;
export type MessagingStageAction = keyof typeof messagingStageRequests;

export type MessagingStageInput = z.input<typeof StageMessagingConnection>;
export const ReserveMessagingConnection = selection.safeExtend({
  connectionId: z.uuid().lowercase(),
  expectedVersion: z.int().positive().lt(Number.MAX_SAFE_INTEGER),
});

// The public receipt carries only the two values needed for a later handoff.
export const MessagingStageReceipt = z.strictObject({
  connectionId: ReserveMessagingConnection.shape.connectionId,
  version: z.literal(1),
});

export function messagingProviderDescriptor(input: z.infer<typeof selection>) {
  const { provider, channelType } = selection.parse(input);
  return {
    provider,
    channelType: channelType ?? provider.toUpperCase(),
    capabilities: providerCapabilities[provider],
  };
}
