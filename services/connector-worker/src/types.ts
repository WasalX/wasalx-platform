import type { TraceCarrier } from "@wasalx/observability";
import type { DirectTicketRead } from "../../../packages/core/src/delivery.js";
import type { ChannelCapabilities, LegacyChannelCapabilities } from "../../../packages/core/src/messaging-contract.js";

export type DrainJob = {
  tenantId: string;
  token: string;
  metaTransitionEventIds?: string[];
  telemetry?: TraceCarrier;
  directTicketRead?: DirectTicketRead;
};
export type DeliveryMedia = {
  id: string;
  zammadAttachmentId?: number;
  zammadUploadId?: string;
  zammadUploadStoreId?: number;
  botMediaAssetId?: string;
  filename: string;
  mimeType: string;
  byteSize: number;
  state: "PENDING" | "READY" | "FAILED";
  mediaObjectId?: string;
  objectKey?: string;
  sha256?: string;
  storedMimeType?: string;
  storedByteSize?: number;
  expiresAt?: string;
  providerMediaId?: string;
};
export type MetaCredentialContext = {
  providerSessionId: string;
  phoneNumberId: string;
  wabaId: string | null;
  appId: string;
  proof: unknown;
  lifecycle?: unknown;
};
export type DeliveryJob = {
  ratingExpiresAt?: string;
  id: string;
  tenantId: string;
  ticketEventExecutionId?: string;
  connectionId: string;
  groupBindingId?: string;
  groupWorkspaceGroupId?: string;
  botConversationId?: string;
  directOrigin?: "BOT" | "HUMAN";
  groupId: string;
  recipientType?: "GROUP" | "DIRECT";
  ticketId?: string;
  articleId?: string;
  text: string;
  contentType: string;
  replyToMessageId?: string;
  mentions?: string[];
  idempotencyKey: string;
  attempts: number;
  provider: "waha" | "meta";
  capabilitySnapshot?: ChannelCapabilities | LegacyChannelCapabilities;
  capabilitySnapshotError?: string;
  sessionId: string;
  connectionSecretReference: string;
  metaCredentialContext?: MetaCredentialContext;
  metaDirectRecipientSnapshot?: unknown;
  metaBillingSnapshot?: unknown;
  providerBaseUrl?: string;
  wahaWorkerId?: string;
  wahaAssignmentFencingToken?: number;
  wahaAssignmentLeaseExpiresAt?: string;
  wahaResponseWindowSeconds?: number;
  zammadBaseUrl: string;
  zammadSecretReference: string;
  agentPrefix?: string;
  agentDisplayName?: string;
  agentIdentityPlacement?: "HEADER" | "FOOTER" | "OFF";
  mediaEnabled: boolean;
  retentionDays: number;
  createdAt?: string;
  batchId?: string;
  batchSequence?: number;
  choices?: {
    buttonLabel?: string;
    options: Array<{ id: string; label: string }>;
  };
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  template?: { name: string; languageCode: string; bodyParameters: string[] };
  ticketTemplate?: { id: string; semanticSha256: string };
  flow?: {
    id: string;
    token: string;
    buttonLabel: string;
    screen?: string;
    data: Record<string, string>;
  };
  media?: DeliveryMedia;
};
export type StatusJob = {
  id: string;
  deliveryId: string;
  tenantId: string;
  ticketId: string;
  state: string;
  externalMessageId?: string;
  safeError?: string;
  attempts: number;
  zammadBaseUrl: string;
  zammadSecretReference: string;
};
export type DirectCustomerCloseJob = {
  id: string;
  tenantId: string;
  instanceId: string;
  ticketId: string;
  state: "QUEUED" | "OUTCOME_UNKNOWN";
  fencingToken: number;
  zammadBaseUrl: string;
  zammadSecretReference: string;
};
export type ConversationStateJob = {
  id: string;
  tenantId: string;
  conversationId: string;
  ticketId: string;
  state: "BOT" | "ACTION_PENDING" | "HANDOFF_PENDING" | "HUMAN" | "RESOLVED";
  conversationFencingToken: number;
  keepOpenEnabled: boolean;
  attempts: number;
  zammadBaseUrl: string;
  zammadSecretReference: string;
};
export type BotActionRequest = {
  id: string;
  requestInput: Record<string, string>;
  actionKey?: string;
  kind: "HTTP_JSON" | "NOTION_CREATE_PAGE";
  endpointUrl: string;
  httpMethod: "GET" | "POST";
  authScheme: "NONE" | "BEARER";
  secretReference?: string;
  headers: Record<string, string>;
  responseMapping: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
};
type BotActionJobBase = BotActionRequest & {
  tenantId: string;
  actionNodeId: string;
  onSuccessNodeId: string;
  onFailureNodeId: string;
  attempts: number;
  fencingToken: number;
  credentialAvailable: boolean;
  recordedResult?:
    | { state: "SUCCEEDED"; variables: Record<string, string> }
    | {
        state: "FAILED_TERMINAL";
        variables: Record<string, string>;
        safeError: string;
      };
};
export type BotActionJob = BotActionJobBase &
  (
    | { origin: "QUALIFICATION" }
    | {
        origin: "DIRECT_FLOW";
        conversationId: string;
        sourceEventId: string;
        flowDefinition: unknown;
        conversationVariables: Record<string, string>;
        zammadTicketId: string;
        zammadBaseUrl: string;
        zammadSecretReference: string;
        handoffZammadGroupId: string;
        handoffZammadOwnerId?: string;
        clientRoute?: ClientRouteDecision;
      }
  );
export type BotHandoffJob = {
  id: string;
  tenantId: string;
  conversationId: string;
  handoffNodeId: string;
  zammadGroupId: string;
  zammadOwnerId?: string;
  priority: "1 low" | "2 normal" | "3 high";
  attempts: number;
  fencingToken: number;
  zammadTicketId: string;
  zammadBaseUrl: string;
  zammadSecretReference: string;
};
export type ResolvedSecret = {
  registrationPin?: string;
  apiKey?: string;
  accessToken?: string;
  token?: string;
  hmacKey?: string;
  routeToken?: string;
  value?: string;
};
export type InboundEvent = {
  id: string;
  tenantId: string;
  connectionId: string;
  provider: "waha" | "meta";
  providerEngine?: "GOWS" | "NOWEB" | "CLOUD_API";
  providerEventId: string;
  eventType: string;
  payload: Record<string, unknown>;
  attempts: number;
  receivedAt?: string;
  metaWebhookAppId?: string;
};
export type GroupCommand = {
  actionId: string;
  input: Record<string, string>;
  successReply: string;
  failureReply: string;
};
export type InboundRule = {
  id: string;
  name: string;
  matcherType:
    "exact_length" | "prefix_length" | "starts_with" | "contains" | "advanced";
  pattern: string;
  prefix: string | null;
  digitLength: number | null;
  priority: number;
  enabled: boolean;
  version: number;
  groupCommand?: GroupCommand;
  teamSenderPolicy?: "include" | "exclude";
};
export type GroupCommandAction = Omit<
  BotActionRequest,
  "id" | "requestInput"
> & { actionId: string; actionDefinitionId: string; revision: number };
export type GroupActionExecution = {
  id: string;
  state:
    | "PREPARED"
    | "RUNNING"
    | "FAILED_RETRYABLE"
    | "SUCCEEDED"
    | "FAILED_TERMINAL"
    | "OUTCOME_UNKNOWN";
  attempts: number;
  action: GroupCommandAction;
  requestInput: Record<string, string>;
  responseVariables: Record<string, string>;
  safeError?: string;
};
export type ClientRouteDecision = {
  versionId: string;
  status: "MATCHED" | "FALLBACK";
  clientId?: string;
  matchedBy:
    "WHATSAPP_GROUP" | "CLIENT_IDENTIFIER" | "EMAIL" | "DOMAIN" | "FALLBACK";
  escalationGroupId?: string;
  escalationOwnerId?: string;
};
export type InboundContext = {
  metaCredentialContext?: MetaCredentialContext;
  participantPhone?: string;
  bindingId: string;
  groupId: string;
  groupName: string;
  connectionName: string;
  connectionPhone?: string;
  zammadGroup: string;
  defaultPriority: "low" | "normal" | "high";
  assignmentMode: "zammad_auto" | "fixed_owner" | "unassigned";
  fixedOwnerId: string | null;
  slaPolicyId: string | null;
  businessHoursMode: "ALWAYS" | "ZAMMAD_CALENDAR";
  businessHoursCalendarId: string | null;
  afterHoursZammadGroupId?: string;
  afterHoursAcknowledgementTemplate?: string;
  acknowledgementTemplate: string;
  groupDisclosureEnabled: boolean;
  groupDisclosureMessage: string | null;
  maxIdentifiers: number;
  agentPrefix: string;
  ruleSetId: string;
  ruleVersion: number;
  rules: InboundRule[];
  zammadBaseUrl: string;
  zammadSecretReference: string;
  connectionSecretReference: string;
  providerBaseUrl?: string;
  providerSessionId: string;
  wahaWorkerId?: string;
  wahaAssignmentFencingToken?: number;
  wahaAssignmentLeaseExpiresAt?: string;
  mediaEnabled: boolean;
  retentionDays: number;
  clientRoute?: ClientRouteDecision;
};
export type InboundMediaContext = Pick<
  InboundContext,
  | "metaCredentialContext"
  | "connectionSecretReference"
  | "providerBaseUrl"
  | "providerSessionId"
  | "wahaWorkerId"
  | "wahaAssignmentFencingToken"
  | "wahaAssignmentLeaseExpiresAt"
  | "mediaEnabled"
  | "retentionDays"
>;
export type DirectBotContext = {
  assignmentId: string;
  assignmentZammadGroup: string;
  connectionName: string;
  connectionPhone?: string;
  participantName?: string;
  participantPhone?: string;
  zammadGroup: string;
  businessHoursMode: "ALWAYS" | "ZAMMAD_CALENDAR";
  businessHoursCalendarId: string | null;
  afterHoursAcknowledgementTemplate?: string;
  afterHoursReplyPeriodMinutes: number;
  ownerId?: string;
  zammadBaseUrl: string;
  zammadSecretReference: string;
  clientRoute?: ClientRouteDecision;
} & InboundMediaContext;
