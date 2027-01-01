import { BadRequestException } from "@nestjs/common";
import { hasCredentialQueryParameter, isCredentialField } from "@wasalx/core/client-routing";
import {
  customHttpCredentialFields as fields,
  customProviderDefinitionSchema,
  type CustomProviderDefinition,
} from "@wasalx/core/custom-http";
import { CanonicalBoundedJsonSchema } from "@wasalx/core/messaging-contract";
import { isOwnedSecretReference } from "@wasalx/core/secret-reference";

type AuthField = (typeof fields)[keyof typeof fields][number];
export type CredentialField = AuthField | "webhook";
export const authFields = Object.values(fields).flat();

export type CustomHttpConfiguration = {
  schemaVersion: 1;
  definition: CustomProviderDefinition;
  webhookSecretRef: string;
};

export function primaryReference({ definition: { auth } }: CustomHttpConfiguration) {
  return auth[fields[auth.scheme][0]]!;
}

function invalid(): never {
  // Never forward parser issues, which can contain caller-supplied values.
  throw new BadRequestException("Invalid custom provider configuration or credential binding");
}

function safeTemplate(value: unknown): boolean {
  if (typeof value === "string")
    return !/secret:\/\/|\b(?:bearer|basic)\s+\S+|-----BEGIN .*PRIVATE KEY/iu.test(value);
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(
    ([key, entry]) => !isCredentialField(key) && !/cookie/iu.test(key) && safeTemplate(entry),
  );
}

export function parseCustomHttpConfiguration(
  tenantId: string,
  connectionId: string,
  input: unknown,
): CustomHttpConfiguration {
  if (
    !input ||
    typeof input !== "object" ||
    !("schemaVersion" in input) ||
    input.schemaVersion !== 1 ||
    !("definition" in input) ||
    !("webhookSecretRef" in input) ||
    Object.keys(input).length !== 3
  )
    invalid();
  const parsed = customProviderDefinitionSchema.safeParse(input.definition);
  if (!parsed.success) invalid();
  const definition = parsed.data;
  const { auth, inbound, outbound, mappings } = definition;
  function owned(field: CredentialField, reference: unknown): reference is string {
    return (
      typeof reference === "string" &&
      isOwnedSecretReference(reference, { kind: "custom-http", tenantId, connectionId, field })
    );
  }
  if (!owned("webhook", input.webhookSecretRef)) invalid();
  const required: readonly AuthField[] = fields[auth.scheme];
  const publicAuth = { ...auth };
  for (const field of authFields) {
    if (required.includes(field) ? !owned(field, auth[field]) : auth[field] !== undefined) invalid();
    delete publicAuth[field];
  }
  const templates = [
    outbound.body,
    ...mappings.inbound.map((rule) => rule.default),
    ...mappings.outbound.map((rule) => rule.default),
  ];
  if (
    templates.some((value) => value !== undefined && !CanonicalBoundedJsonSchema.safeParse(value).success) ||
    hasCredentialQueryParameter(new URL(outbound.url)) ||
    (auth.tokenUrl && hasCredentialQueryParameter(new URL(auth.tokenUrl))) ||
    Object.keys(outbound.headers).some((name) => name.toLowerCase() === auth.header?.toLowerCase()) ||
    !safeTemplate(outbound.headers) ||
    !safeTemplate(templates) ||
    /secret:\/\/|\\u0000|-----BEGIN [A-Z ]*PRIVATE KEY/iu.test(
      JSON.stringify({ ...definition, auth: publicAuth }),
    ) ||
    !inbound.signatureHeader ||
    !inbound.timestampHeader ||
    !inbound.hmacAlgorithm ||
    inbound.signatureHeader.toLowerCase() === inbound.timestampHeader.toLowerCase()
  )
    invalid();
  const configuration = { schemaVersion: 1 as const, definition, webhookSecretRef: input.webhookSecretRef };
  if (Buffer.byteLength(JSON.stringify(configuration)) > 65536) invalid();
  return configuration;
}
