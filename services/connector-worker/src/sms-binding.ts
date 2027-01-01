import { z } from "zod";
import { twilioSmsBinding } from "../../../packages/connectors/src/sms/twilio.js";
import { unifonicSmsBinding } from "../../../packages/connectors/src/sms/unifonic-adapter.js";
import { vonageSmsBinding } from "../../../packages/connectors/src/sms/vonage-adapter.js";
import { SMS_PROVIDER_IDS } from "../../../packages/core/src/sms.js";

export const smsStatusSuffix = "?event=status";
export const smsWebhookPrefix = (provider: string) =>
  `/webhooks/channels/${provider}/`;
export const smsRouteToken = z.string().regex(/^[\w-]{43}$/u);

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
  const parsed = settings.safeParse({ provider, configuration }).data;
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
  const prefix = smsWebhookPrefix(provider);
  if (provider === SMS_PROVIDER_IDS.twilio) {
    if (
      !URL.canParse(publicOrigin) ||
      new URL(publicOrigin).origin !== publicOrigin ||
      !smsRouteToken.safeParse(routeToken).success
    )
      throw new Error("SMS callback unavailable");
    const inboundUrl = publicOrigin + prefix + routeToken;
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
    if (
      routeToken !== undefined &&
      !smsRouteToken.safeParse(routeToken).success
    )
      throw new Error("SMS callback unavailable");
    return {
      preset: "vonageSms",
      config: {
        ...scope,
        ...configuration,
        webhookPath: prefix + (routeToken ?? ""),
      },
    } as const;
  }
  return {
    preset: "unifonicSms",
    config: { ...scope, ...configuration },
  } as const;
}
