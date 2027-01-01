import { providerCapabilities } from "../../packages/core/dist/messaging-providers.js";

export const expectedCapabilities = (receipts) => ({
  ...providerCapabilities.custom_http,
  text: true,
  media: false,
  direct: true,
  readReceipts: receipts,
  deliveryReceipts: receipts,
  authModes: ["CUSTOM_HTTP"],
});

export const tenant = "aaaaaaaa-0000-4000-8000-000000000001";
export const connection = "00000000-0000-4000-8000-000000000002";
export const reference = (field) =>
  `secret://tenants/${tenant}/custom-http/${connection}/${field}/00000000-0000-4000-8000-000000000003`;
const signing = {
  signatureHeader: "X-Signature",
  timestampHeader: "X-Time",
  hmacAlgorithm: "SHA256",
};
const bearer = { scheme: "BEARER", token: reference("token") };
export const provider = (signed = true, auth = { ...bearer }) => ({
  definition: {
    identity: { id: "synthetic", name: "Synthetic" },
    channelKind: "CHAT",
    capabilities: { receipts: true, media: true },
    auth,
    outbound: {
      method: "POST",
      url: "https://example.invalid/messages",
      body: { text: "{{/text}}" },
    },
    inbound: { path: "/events", dedupePointer: "/id", ...(signed && signing) },
    mappings: { inbound: [{ source: "/id", target: "/messageId" }] },
  },
  webhookSecretRef: reference("webhook"),
});
