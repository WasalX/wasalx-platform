export const tenant = "00000000-0000-4000-8000-000000000001";
export const connection = "00000000-0000-4000-8000-000000000002";
export const reference = (field) =>
  `secret://tenants/${tenant}/custom-http/${connection}/${field}/00000000-0000-4000-8000-000000000003`;
export const provider = () => ({
  definition: {
    identity: { id: "synthetic", name: "Synthetic" },
    channelKind: "CHAT",
    capabilities: {},
    auth: { scheme: "BEARER", token: reference("token") },
    outbound: {
      method: "POST",
      url: "https://example.invalid/messages",
      body: { text: "{{/text}}" },
    },
    inbound: {
      path: "/events",
      signatureHeader: "X-Signature",
      timestampHeader: "X-Time",
      hmacAlgorithm: "SHA256",
    },
    mappings: {},
  },
  webhookSecretRef: reference("webhook"),
});
