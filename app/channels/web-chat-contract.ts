import { z } from "zod";
import type { Locale } from "../../lib/i18n/locales";
import { ReserveMessagingConnection } from "../../packages/core/src/messaging-providers";
import { webChatPublicBrand } from "../../packages/core/src/web-chat-brand";
import {
  webChatIdentifier,
  webChatSessionPolicy,
} from "../../packages/core/src/web-chat-session";

const origin = webChatSessionPolicy.shape.allowedOrigins.element;
const hostname = (value: string) =>
  new URL(value).hostname.replace(/\.+$/u, "");
export const deployment = z
  .strictObject({
    portalOrigin: origin,
    widgetOrigin: origin,
    apiOrigin: origin,
    recoveryScope: z.string().min(1),
  })
  .refine(
    ({ widgetOrigin, apiOrigin, portalOrigin }) =>
      new Set([widgetOrigin, apiOrigin, portalOrigin]).size === 3 &&
      hostname(widgetOrigin) !== hostname(portalOrigin),
    { when: ({ issues }) => !issues.length },
  );
export type Deployment = z.infer<typeof deployment>;

// The control API caps the expanded configuration before reservation.
function withinRevisionLimit(input: Record<string, unknown>) {
  const policy = { ...input };
  delete policy.connectionId;
  delete policy.expectedVersion;
  const json = JSON.stringify(policy, null, 1);
  return new TextEncoder().encode(json).length <= 65_536;
}

export function websitePolicy(hosts: Deployment) {
  const { widgetOrigin, apiOrigin, portalOrigin } = hosts;
  const excluded = new Set([widgetOrigin, apiOrigin, portalOrigin]);
  return webChatSessionPolicy
    .safeExtend({
      // No server-side visitor signer is provisioned by this portal.
      allowAnonymous: z.literal(true),
      publicBrand: webChatPublicBrand,
      allowedOrigins: webChatSessionPolicy.shape.allowedOrigins.refine(
        (sites) => sites.every((site) => !excluded.has(site)),
      ),
    })
    .refine(withinRevisionLimit, { path: ["allowedOrigins"] });
}

export function activation(hosts: Deployment) {
  return websitePolicy(hosts).safeExtend({
    connectionId: ReserveMessagingConnection.shape.connectionId,
    expectedVersion: ReserveMessagingConnection.shape.expectedVersion,
  });
}
export type Activation = z.output<ReturnType<typeof activation>>;

export function activationReceipt(input: Activation) {
  return z.strictObject({
    connectionId: z.literal(input.connectionId),
    version: z.int().gt(input.expectedVersion),
    widgetId: webChatIdentifier,
  });
}

export function installModule(
  hosts: Deployment,
  widgetId: string,
  locale: Locale,
) {
  const literal = (value: string) =>
    JSON.stringify(value)
      .replaceAll("<", "\\u003c")
      .replaceAll(">", "\\u003e")
      .replaceAll("&", "\\u0026");
  return `import { mountWebsiteChat } from "/web-chat/website.js";

const dispose = mountWebsiteChat({
  target: document.body,
  widgetOrigin: ${literal(hosts.widgetOrigin)},
  apiOrigin: ${literal(hosts.apiOrigin)},
  widgetId: ${literal(widgetId)},
  locale: ${literal(locale)},
});`;
}
