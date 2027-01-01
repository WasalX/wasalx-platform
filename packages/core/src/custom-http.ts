import { renderOutboundBody } from "./custom-http-mapping.js";
import { ChannelCapabilitiesSchema } from "./messaging-contract.js";
import {
  CustomChannelKind,
  providerCapabilities,
} from "./messaging-providers.js";
import { z } from "zod";
import {
  containsControlCharacters,
  decodePointer,
  hasTargetCollision,
} from "./custom-http-pointer.js";

export { decodePointer };

export const SECRET_REFERENCE =
  /^secret:\/\/[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;
export const secretReference = z
  .string()
  .regex(SECRET_REFERENCE, "must be a secret:// reference");
export const CANONICAL_FIELDS = [
  "messageId",
  "participantId",
  "participantName",
  "participantPhone",
  "text",
  "timestamp",
  "eventKind",
  "groupId",
  "quotedMessageId",
  "media.url",
  "media.mimeType",
  "media.fileName",
  "media.type",
  "receipt.externalMessageId",
  "receipt.status",
  "receipt.providerStatus",
  "receipt.timestamp",
] as const;
export type CanonicalField = (typeof CANONICAL_FIELDS)[number];
// Field names use dots, but in a JSON Pointer a dot is part of a literal key.
const canonicalPointers = new Set(
  CANONICAL_FIELDS.map((field) => "/" + field.replaceAll(".", "/")),
);
export const canonicalPath = z
  .string()
  .refine(
    (value) =>
      canonicalPointers.has(value) ||
      CANONICAL_FIELDS.includes(value as CanonicalField),
    "target must be an allowed canonical field",
  );

const pointer = z
  .string()
  .refine(
    (value) => decodePointer(value) !== undefined,
    "must be a safe, bounded RFC 6901 JSON Pointer",
  );

const safeUrl = z
  .string()
  .url()
  .refine((value) => {
    try {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        !url.username &&
        !url.password &&
        !url.hash &&
        !containsControlCharacters(value)
      );
    } catch {
      return false;
    }
  }, "must be an HTTPS URL without credentials, fragments, or control characters")
  .refine((value) => {
    const authority = value.match(/^https:\/\/([^/?#]*)/i)?.[1] ?? "";
    return !authority.includes("{{") && !authority.includes("}}");
  }, "URL authority cannot contain templates");

const template = z
  .string()
  .max(2048)
  .refine(
    (value) => !containsControlCharacters(value),
    "contains control characters",
  );
const mappingRule = z
  .object({
    source: pointer,
    target: pointer,
    required: z.boolean().default(false),
    default: z.unknown().optional(),
  })
  .strict();
const canonicalPointer = pointer.refine(
  (value) => canonicalPath.safeParse(value).success,
  "must point to an allowed canonical field",
);

// The primary outbound credential comes first for each scheme.
export const customHttpCredentialFields = {
  BEARER: ["token"],
  API_KEY_HEADER: ["key"],
  BASIC: ["password", "username"],
  HMAC: ["secret"],
  OAUTH2_CLIENT_CREDENTIALS: ["clientSecret", "clientId"],
} as const;

// Keep the connector's validation errors in their original field order.
const requiredAuthFields = {
  BEARER: customHttpCredentialFields.BEARER,
  API_KEY_HEADER: [...customHttpCredentialFields.API_KEY_HEADER, "header"],
  BASIC: [...customHttpCredentialFields.BASIC].reverse(),
  HMAC: [...customHttpCredentialFields.HMAC, "algorithm", "signatureHeader"],
  OAUTH2_CLIENT_CREDENTIALS: [
    ...customHttpCredentialFields.OAUTH2_CLIENT_CREDENTIALS,
    "tokenUrl",
  ].reverse(),
};

const mappingFields = z.object({
  mappings: z
    .object({
      inbound: z
        .array(mappingRule.extend({ target: canonicalPointer }))
        .max(64)
        .default([]),
      outbound: z
        .array(mappingRule.extend({ source: canonicalPointer }))
        .max(64)
        .default([]),
    })
    .strict(),
  limits: z
    .object({
      maxMappingDepth: z.number().int().min(1).max(16).default(8),
      maxMappingCount: z.number().int().min(1).max(64).default(64),
    })
    .strict()
    .default({ maxMappingDepth: 8, maxMappingCount: 64 }),
});

function validateMappings(
  definition: z.infer<typeof mappingFields>,
  ctx: z.RefinementCtx,
) {
  if (
    definition.mappings.inbound.length > definition.limits.maxMappingCount ||
    definition.mappings.outbound.length > definition.limits.maxMappingCount
  )
    ctx.addIssue({
      code: "custom",
      path: ["mappings"],
      message: "mapping count exceeds configured limit",
    });
  for (const [direction, rules] of Object.entries(definition.mappings)) {
    if (hasTargetCollision(rules))
      ctx.addIssue({
        code: "custom",
        path: ["mappings", direction],
        message: "mapping targets must not overlap",
      });
    for (const rule of rules) {
      if (
        rule.source.split("/").length - 1 > definition.limits.maxMappingDepth ||
        rule.target.split("/").length > definition.limits.maxMappingDepth + 1
      )
        ctx.addIssue({
          code: "custom",
          path: ["mappings", direction],
          message: "mapping depth exceeds configured limit",
        });
    }
  }
}

// The wizard may have only mapping fields while the transport is still incomplete.
export const mappingDraftSchema = mappingFields.superRefine(validateMappings);

export const customProviderDefinitionSchema = z
  .object({
    identity: z
      .object({
        id: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[a-z0-9][a-z0-9._-]*$/),
        name: z.string().min(1).max(160),
        version: z
          .string()
          .regex(/^\d+\.\d+\.\d+$/)
          .default("1.0.0"),
      })
      .strict(),
    channelKind: CustomChannelKind,
    capabilities: z
      .object({
        sendText: z.boolean().default(true),
        receiveText: z.boolean().default(true),
        receipts: z.boolean().default(false),
        media: z.boolean().default(false),
        groups: z.boolean().default(false),
      })
      .strict(),
    auth: z
      .object({
        scheme: z.enum([
          "BEARER",
          "API_KEY_HEADER",
          "BASIC",
          "HMAC",
          "OAUTH2_CLIENT_CREDENTIALS",
        ]),
        token: secretReference.optional(),
        header: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .optional(),
        key: secretReference.optional(),
        username: secretReference.optional(),
        password: secretReference.optional(),
        secret: secretReference.optional(),
        algorithm: z.enum(["SHA256", "SHA512"]).optional(),
        signatureHeader: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .optional(),
        timestampHeader: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .optional(),
        tokenUrl: safeUrl.optional(),
        clientId: secretReference.optional(),
        clientSecret: secretReference.optional(),
        scopes: z.array(z.string().min(1).max(128)).max(20).optional(),
      })
      .strict()
      .superRefine((auth, ctx) => {
        for (const field of requiredAuthFields[auth.scheme])
          if (!auth[field as keyof typeof auth])
            ctx.addIssue({
              code: "custom",
              path: [field],
              message: `${field} is required for ${auth.scheme}`,
            });
        if (
          auth.scheme === "HMAC" &&
          auth.timestampHeader &&
          !auth.signatureHeader
        )
          ctx.addIssue({
            code: "custom",
            path: ["signatureHeader"],
            message: "signatureHeader is required for HMAC",
          });
      }),
    outbound: z
      .object({
        method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
        url: safeUrl,
        headers: z
          .record(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), template)
          .default({}),
        body: z.unknown().optional(),
        timeoutMs: z.number().int().min(100).max(30_000).default(10_000),
        retries: z.number().int().min(0).max(2).default(0),
        maxRequestBytes: z
          .number()
          .int()
          .min(1)
          .max(1_048_576)
          .default(262_144),
        maxResponseBytes: z
          .number()
          .int()
          .min(1)
          .max(4_194_304)
          .default(1_048_576),
        idempotencyHeader: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .default("Idempotency-Key"),
      })
      .strict(),
    inbound: z
      .object({
        path: z
          .string()
          .min(1)
          .max(256)
          .regex(/^\/[A-Za-z0-9_./-]*$/),
        methods: z
          .array(z.enum(["POST", "PUT", "PATCH"]))
          .min(1)
          .max(3)
          .default(["POST"]),
        signatureHeader: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .optional(),
        timestampHeader: z
          .string()
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
          .optional(),
        hmacAlgorithm: z.enum(["SHA256", "SHA512"]).optional(),
        replayWindowSeconds: z.number().int().min(1).max(86_400).default(300),
        dedupePointer: pointer.optional(),
        maxBodyBytes: z.number().int().min(1).max(4_194_304).default(1_048_576),
      })
      .strict(),
    ...mappingFields.shape,
  })
  .strict()
  .superRefine(validateMappings)
  .superRefine((definition, ctx) => {
    if (
      definition.inbound.signatureHeader &&
      !definition.inbound.hmacAlgorithm &&
      definition.auth.scheme !== "HMAC"
    )
      ctx.addIssue({
        code: "custom",
        path: ["inbound", "hmacAlgorithm"],
        message: "hmacAlgorithm is required with signatureHeader",
      });
  });

export type CustomProviderDefinition = z.infer<
  typeof customProviderDefinitionSchema
>;
export function parseCustomProviderDefinition(
  input: unknown,
): CustomProviderDefinition {
  return customProviderDefinitionSchema.parse(input);
}

export const customHttpBindingSchema = z.strictObject({
  definition: customProviderDefinitionSchema,
  webhookSecretRef: secretReference,
});
export type CustomHttpBinding = z.infer<typeof customHttpBindingSchema>;
export const customHttpConfigurationSchema = customHttpBindingSchema.extend({
  schemaVersion: z.literal(1),
});
export type CustomHttpConfiguration = z.infer<
  typeof customHttpConfigurationSchema
>;

// A template can discard mapped values. Probe only the attachment field so
// unrelated required inputs do not mask what is actually sent.
function carriesMedia(definition: CustomProviderDefinition) {
  const outbound = definition.mappings.outbound.filter(
    (rule) => rule.source === "/media/url",
  );
  const config = { ...definition, mappings: { inbound: [], outbound } };
  const body = (url: string) =>
    JSON.stringify(renderOutboundBody(config, { media: { url } }));
  return body("a") !== body("b");
}

export function customHttpCapabilities(definition: CustomProviderDefinition) {
  const { sendText, media, groups, receipts } = definition.capabilities;
  return ChannelCapabilitiesSchema.parse({
    ...providerCapabilities.custom_http,
    text: sendText,
    media: media && carriesMedia(definition),
    groups,
    direct: true,
    readReceipts: receipts,
    deliveryReceipts: receipts,
  });
}
