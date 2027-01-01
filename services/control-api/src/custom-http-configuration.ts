import { BadRequestException } from "@nestjs/common";
import {
  hasCredentialQueryParameter,
  hasCredentialFields,
} from "@wasalx/core/client-routing";
import {
  customHttpCredentialFields as fields,
  customHttpConfigurationSchema,
  decodePointer,
  type CustomHttpConfiguration,
} from "@wasalx/core/custom-http";
import { CanonicalBoundedJsonSchema } from "@wasalx/core/messaging-contract";
import { isOwnedSecretReference } from "@wasalx/core/secret-reference";

type AuthField = (typeof fields)[keyof typeof fields][number];
export type CredentialField = AuthField | "webhook";
export const authFields = Object.values(fields).flat();

export function primaryReference(config: CustomHttpConfiguration) {
  const { auth } = config.definition;
  return auth[fields[auth.scheme][0]]!;
}

function invalid(): never {
  // Never forward parser issues, which can contain caller-supplied values.
  throw new BadRequestException(
    "Invalid custom provider or credential binding",
  );
}

const optionalTemplate = CanonicalBoundedJsonSchema.optional();

function sensitive(keys: string[]) {
  return hasCredentialFields(keys) || keys.some((key) => /cookie/iu.test(key));
}

function safeTemplate(value: unknown): boolean {
  if (typeof value === "string")
    return !/secret:\/\/|\b(?:bearer|basic)\s+\S+|-----BEGIN .*PRIVATE KEY/iu.test(
      value,
    );
  if (!value || typeof value !== "object") return true;
  return (
    !sensitive(Object.keys(value)) && Object.values(value).every(safeTemplate)
  );
}

export function parseCustomHttpConfiguration(
  tenantId: string,
  connectionId: string,
  input: unknown,
): CustomHttpConfiguration {
  const parsed = customHttpConfigurationSchema.safeParse(input);
  if (!parsed.success) invalid();
  const { definition, webhookSecretRef } = parsed.data;
  const { auth, inbound, outbound, mappings } = definition;
  const scope = { kind: "custom-http", tenantId, connectionId } as const;
  function owned(field: CredentialField, reference?: string) {
    return reference && isOwnedSecretReference(reference, { ...scope, field });
  }
  if (!owned("webhook", webhookSecretRef)) invalid();
  const required: readonly AuthField[] = fields[auth.scheme];
  const publicAuth = { ...auth };
  for (const field of authFields) {
    if (required.includes(field)) {
      if (!owned(field, auth[field])) invalid();
    } else if (auth[field] !== undefined) invalid();
    delete publicAuth[field];
  }
  const templates = [outbound.body];
  for (const rule of [...mappings.inbound, ...mappings.outbound]) {
    if (rule.default === undefined) continue;
    const path = decodePointer(rule.target);
    if (!path || sensitive(path)) invalid();
    templates.push(rule.default);
  }
  for (const value of templates) {
    if (!optionalTemplate.safeParse(value).success) invalid();
  }
  if (
    hasCredentialQueryParameter(new URL(outbound.url)) ||
    (auth.tokenUrl && hasCredentialQueryParameter(new URL(auth.tokenUrl))) ||
    Object.keys(outbound.headers).some(
      (name) => name.toLowerCase() === auth.header?.toLowerCase(),
    ) ||
    !safeTemplate(outbound.headers) ||
    !safeTemplate(templates) ||
    /secret:\/\/|\\u0000|-----BEGIN [A-Z ]*PRIVATE KEY/iu.test(
      JSON.stringify({ ...definition, auth: publicAuth }),
    ) ||
    !inbound.signatureHeader ||
    !inbound.timestampHeader ||
    !inbound.hmacAlgorithm ||
    inbound.signatureHeader.toLowerCase() ===
      inbound.timestampHeader.toLowerCase()
  )
    invalid();
  if (Buffer.byteLength(JSON.stringify(parsed.data)) > 65536) invalid();
  return parsed.data;
}
