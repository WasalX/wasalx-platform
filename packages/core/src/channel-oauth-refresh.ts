import { z } from "zod";
import { xOAuthScopes } from "./x-access.js";

const requiredScopes = [
  "message.list.read",
  "message.list.send",
  "message.list.manage",
  "user.account.type",
];
export const tikTokMessagingScope = z
  .string()
  .max(4096)
  .refine((value) => {
    const items = value.split(",");
    const unique = new Set(items);
    return (
      items.every((item) => /^[\w.-]+$/u.test(item)) &&
      unique.size === items.length &&
      requiredScopes.every((scope) => unique.has(scope))
    );
  });

const uuid = z.uuid().lowercase();
const instant = z.int().positive();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const slot = z.uuidv4().lowercase();
const scopeBinding = z.strictObject({
  tenantId: uuid,
  actorId: uuid,
  connectionId: uuid,
  provider: z.enum(["x", "tiktok"]),
  version: instant.lt(Number.MAX_SAFE_INTEGER),
  revisionId: uuid,
  registrationDigest: digest,
});
const slots = z.strictObject({ primaryId: slot, refreshId: slot });
const common = slots.extend({
  registrationDigest: digest,
  registrationVersion: instant.min(2),
  approvalId: uuid,
  expiresAtMs: instant,
});
const x = common.extend({
  provider: z.literal("x"),
  refreshId: slot.optional(),
  accountId: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  clientId: z.string().regex(/^[\w-]{1,256}={0,2}$/u),
  mode: z.enum(["public", "confidential"]),
  scopes: xOAuthScopes.transform((items) => items.sort()),
});
const tiktok = common.extend({
  provider: z.literal("tiktok"),
  refreshTokenExpiresAtMs: instant,
  appId: z.string().regex(/^[1-9][0-9]{0,511}$/u),
  businessId: z
    .string()
    .regex(/^[!-~]{1,512}$/u)
    .refine((s) => !/secret:\/\//iu.test(s)),
  scope: tikTokMessagingScope.transform((s) => s.split(",").sort().join(",")),
  hasAdvancedAccess: z.literal(true),
});
const oauth = z
  .discriminatedUnion("provider", [x, tiktok])
  .refine(
    (row) =>
      row.primaryId !== row.refreshId &&
      (row.provider !== "x" ||
        row.scopes.includes("offline.access") === Boolean(row.refreshId)),
  );
const evidence = z.strictObject({
  scope: scopeBinding,
  oauth,
  consentVerified: z.literal(true),
  eligible: z.literal(true),
  validFromMs: instant,
  expiresAtMs: instant,
  registration: z.discriminatedUnion("provider", [
    z.strictObject({
      provider: z.literal("x"),
      appEntitled: z.literal(true),
      meteredApproved: z.literal(true),
    }),
    z.strictObject({
      provider: z.literal("tiktok"),
      authorizationUrl: z.url({ protocol: /^https$/u }).max(8192),
      redirectUri: z.url({ protocol: /^https$/u }).max(512),
    }),
  ]),
});
const secret = z
  .string()
  .regex(/^[!-~]{1,4096}$/u)
  .refine((s) => !/secret:\/\//iu.test(s));
export const ChannelRefresh = {
  scope: scopeBinding,
  oauth,
  evidence,
  slots: slots.strip(),
  instant,
  secret,
  sidecar: z.strictObject({ value: secret }),
  proof: z.strictObject({ claimId: z.string().regex(/^[\w-]{43}$/u) }),
  xScopes: x.shape.scopes,
  tikTokScope: tiktok.shape.scope,
};
