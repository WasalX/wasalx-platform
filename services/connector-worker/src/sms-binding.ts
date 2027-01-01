import { z } from "zod";
import { twilioSmsBinding } from "../../../packages/connectors/src/sms/twilio.js";
import { unifonicSmsBinding } from "../../../packages/connectors/src/sms/unifonic-adapter.js";
import { vonageSmsBinding } from "../../../packages/connectors/src/sms/vonage-adapter.js";
import { SMS_PROVIDER_IDS } from "../../../packages/core/src/sms.js";

export const smsStatusSuffix = "?event=status";
export const smsWebhookPrefix = (provider: string) =>
  `/webhooks/channels/${provider}/`;
export const smsRouteToken = z.string().regex(/^[\w-]{43}$/u);
const twilioStageId = z.uuidv4().lowercase();

const owned = { tenantId: true, connectionId: true } as const;
const settings = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal(SMS_PROVIDER_IDS.twilio),
    configuration: twilioSmsBinding.omit({
      ...owned,
      inboundUrl: true,
      statusCallbackUrl: true,
    }),
  }),
  z.object({
    provider: z.literal(SMS_PROVIDER_IDS.vonage),
    configuration: z.strictObject(vonageSmsBinding.shape).omit({
      ...owned,
      webhookPath: true,
    }),
  }),
  z.object({
    provider: z.literal(SMS_PROVIDER_IDS.unifonic),
    configuration: z.strictObject(unifonicSmsBinding.shape).omit(owned),
  }),
]);

export function parseSmsSettings(provider: string, configuration: unknown) {
  // The shared handoff destination belongs to routing, never to the gateway.
  const revision = z
    .looseObject({
      zammadHandoff: z
        .strictObject({ groupId: z.string().regex(/^[1-9]\d{0,9}$/u) })
        .optional(),
    })
    .safeParse(configuration).data;
  if (!revision) throw new Error("Invalid SMS revision");
  delete revision.zammadHandoff;
  // Adoption binds the PostgreSQL UUID text to the active Twilio route.
  // Keep it in the original revision for the lock comparison, never in the adapter.
  if (
    provider === SMS_PROVIDER_IDS.twilio &&
    Object.hasOwn(revision, "stageId")
  ) {
    if (!twilioStageId.safeParse(revision.stageId).success)
      throw new Error("Invalid SMS revision");
    delete revision.stageId;
  }
  const parsed = settings.safeParse({ provider, configuration: revision }).data;
  if (!parsed) throw new Error("Invalid SMS settings");
  return parsed;
}

// Complete the adapter binding with server-owned values only. The native
// adapters and transport validate the assembled binding, including aliases.
export function nativeSmsBinding(
  { tenantId, connectionId }: { tenantId: string; connectionId: string },
  { provider, configuration }: z.infer<typeof settings>,
  publicOrigin: string,
  routeToken?: string,
) {
  const scope = { tenantId, connectionId };
  if (routeToken !== undefined && !smsRouteToken.safeParse(routeToken).success)
    throw new Error("SMS callback unavailable");
  const path = smsWebhookPrefix(provider) + (routeToken ?? "");
  if (provider === SMS_PROVIDER_IDS.twilio) {
    if (
      !URL.canParse(publicOrigin) ||
      new URL(publicOrigin).origin !== publicOrigin ||
      !routeToken
    )
      throw new Error("SMS callback unavailable");
    const inboundUrl = publicOrigin + path;
    return {
      preset: "twilioSms",
      config: {
        ...scope,
        ...configuration,
        inboundUrl,
        statusCallbackUrl: inboundUrl + smsStatusSuffix,
      },
      authTokenRef: `secret://${tenantId}/connections/${connectionId}/twilio/token`,
    } as const;
  }
  if (provider === SMS_PROVIDER_IDS.vonage) {
    // Only webhook verification consumes this path. Vonage uses the URL
    // registered on the account, never a callback supplied with a send.
    const config = { ...scope, ...configuration, webhookPath: path };
    return { preset: "vonageSms", config } as const;
  }
  return {
    preset: "unifonicSms",
    config: { ...scope, ...configuration },
  } as const;
}
