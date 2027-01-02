import { englishProviderMessages as en } from "../../lib/i18n/messages/en/custom-provider.ts";
import { arabicProviderMessages as ar } from "../../lib/i18n/messages/ar/custom-provider.ts";
import { CanonicalBoundedJsonSchema } from "../../packages/core/src/messaging-contract.ts";
import {
  hasCredentialQueryParameter,
  hasCredentialFields,
} from "../../packages/core/src/client-routing.ts";
import {
  customHttpBindingSchema,
  type CustomHttpBinding as ProviderDraft,
  customHttpCredentialFields as credentials,
  secretReference,
  type CustomProviderDefinition,
} from "../../packages/core/src/custom-http.ts";

export const providerMessages = { en, ar };
export type { ProviderDraft };
export type Auth = CustomProviderDefinition["auth"];
export const fields = customHttpBindingSchema.shape.definition.shape;
export { credentials };

function signed(inbound: CustomProviderDefinition["inbound"]) {
  const { signatureHeader, timestampHeader, hmacAlgorithm } = inbound;
  return (
    signatureHeader &&
    timestampHeader &&
    hmacAlgorithm &&
    signatureHeader.toLowerCase() !== timestampHeader.toLowerCase()
  );
}

export const configurationSchema = customHttpBindingSchema.refine(
  ({ definition }) => signed(definition.inbound),
);

// Retain only public settings from the starter. Never carry a previous
// scheme's references into a new one, including the examples in presets.
export function newAuth(scheme: Auth["scheme"], source?: Auth): Auth {
  const auth: Auth = { scheme };
  if (scheme === "HMAC") {
    auth.algorithm = source?.algorithm ?? "SHA256";
    auth.signatureHeader = source?.signatureHeader ?? "X-Signature";
    auth.timestampHeader = source?.timestampHeader;
  }
  if (scheme === "API_KEY_HEADER") auth.header = source?.header ?? "X-API-Key";
  for (const key of credentials[scheme]) auth[key] = "";
  return auth;
}

export function startDraft(preset: CustomProviderDefinition): ProviderDraft {
  const definition = structuredClone(preset);
  definition.auth = newAuth(preset.auth.scheme, preset.auth);
  if (!signed(definition.inbound)) {
    definition.capabilities.receiveText = false;
    definition.capabilities.receipts = false;
  }
  return { definition, webhookSecretRef: "" };
}

export function referenceOnly(input: string) {
  return secretReference.safeParse(input).data ?? "";
}

export function validEndpoint(input: string) {
  const result = fields.outbound.shape.url.safeParse(input);
  return result.success && !hasCredentialQueryParameter(new URL(result.data));
}

// Authentication belongs in the reference fields, never in template literals.
function checkTemplate(key: string, value: unknown) {
  if (
    hasCredentialFields([key]) ||
    /cookie/iu.test(key) ||
    (typeof value === "string" &&
      /secret:\/\/|\b(?:bearer|basic)\s+\S+|-----BEGIN .*PRIVATE KEY/iu.test(
        value,
      ))
  )
    throw new Error("credential");
  return value;
}

export function parseTemplate(
  key: "headers" | "body",
  input: string,
  authHeader?: string,
) {
  try {
    if (key === "body" && !input.trim()) return { body: undefined };
    const value: unknown = JSON.parse(input, checkTemplate);
    if (key === "body")
      return { body: CanonicalBoundedJsonSchema.parse(value) };
    const headers = fields.outbound.shape.headers.parse(value);
    const reserved = authHeader?.toLowerCase();
    if (!Object.keys(headers).some((k) => k.toLowerCase() === reserved))
      return { headers };
  } catch {
    // Never display parser messages, which can include pasted values.
  }
  return null;
}
