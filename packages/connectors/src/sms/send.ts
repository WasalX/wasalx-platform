import { z } from "zod";
import {
  defaultResolveDns,
  pinnedDispatcher,
  resolveAndValidate,
  validateUrl,
  type ResolveDns,
} from "../../../core/src/custom-http-transport.js";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import { renderTemplate } from "../../../core/src/custom-http-mapping.js";
import { customHttpPresets } from "../custom-http/presets.js";
import { secretReference } from "../../../core/src/custom-http.js";
import type { OutboundResult } from "../custom-http/ssrf.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import { takeSmsRecipient } from "./dispatch.js";
import { twilioSmsBinding, type TwilioSmsDependencies } from "./twilio.js";
import {
  unifonicSmsBinding,
  type UnifonicSmsDependencies,
} from "./unifonic-adapter.js";
import { encodeUnifonicForm, unifonicEndpoint } from "./unifonic.js";
import {
  vonageSmsBinding,
  type VonageSmsDependencies,
} from "./vonage-adapter.js";
import { vonageWebhookSettings } from "./vonage-webhook.js";

const twilioTemplate = customHttpPresets.twilioSms.outbound.url;
const vonageEndpoint = customHttpPresets.vonageSms.outbound.url;
const bindingSchema = z.discriminatedUnion("preset", [
  z
    .strictObject({
      preset: z.literal("twilioSms"),
      config: twilioSmsBinding,
      authTokenRef: secretReference,
    })
    .refine(({ config: { tenantId, connectionId }, authTokenRef }) => {
      const prefix = `secret://${tenantId}/connections/${connectionId}/twilio/`;
      return (
        ![".", ".."].includes(connectionId) &&
        authTokenRef.startsWith(prefix) &&
        /^[\w-]{1,128}$/u.test(authTokenRef.slice(prefix.length))
      );
    }),
  z.strictObject({ preset: z.literal("vonageSms"), config: vonageSmsBinding }),
  z.strictObject({
    preset: z.literal("unifonicSms"),
    config: unifonicSmsBinding,
  }),
]);
export type NativeSmsBinding = z.input<typeof bindingSchema>;
type SendRequest = Parameters<
  (
    TwilioSmsDependencies | VonageSmsDependencies | UnifonicSmsDependencies
  )["send"]
>[0];

export type NativeSmsTransport = {
  resolveSecret(
    input: Readonly<
      ConnectorConnectionContext & {
        provider: string;
        reference: string;
        signal: AbortSignal;
      }
    >,
  ): Promise<string | undefined>;
  signal?: AbortSignal;
  resolve?(hostname: string, signal: AbortSignal): ReturnType<ResolveDns>;
  fetch?: typeof fetch;
};

function basic(user: string, password: string) {
  return "Basic " + Buffer.from(user + ":" + password).toString("base64");
}

// Snapshot the adapter's fields before any await. Neither a request-supplied
// URL nor a request-supplied encoder may receive a resolved credential.
function prepare(binding: NativeSmsBinding, request: SendRequest) {
  const recipient = takeSmsRecipient(request);
  if (
    !recipient ||
    request.tenantId !== binding.config.tenantId ||
    request.connectionId !== binding.config.connectionId ||
    request.retries !== 0 ||
    !/^[a-f0-9]{64}$/u.test(request.idempotencyKey)
  )
    return;
  if (binding.preset === "twilioSms" && request.preset === binding.preset) {
    const { accountSid, sender, statusCallbackUrl } = binding.config;
    const { To, Body, From, StatusCallback } = request.fields;
    if (
      request.accountId !== accountSid ||
      From !== sender ||
      StatusCallback !== statusCallbackUrl ||
      To !== recipient
    )
      return;
    // https://www.twilio.com/docs/messaging/api/message-resource
    const url = renderTemplate(twilioTemplate, {
      accountId: accountSid,
    });
    if (typeof url !== "string") return;
    return {
      url,
      refs: [binding.authTokenRef],
      form: ([token]: string[]) => ({
        authorization: basic(accountSid, token),
        body: new URLSearchParams({
          To,
          Body,
          From,
          StatusCallback,
        }).toString(),
      }),
    };
  }
  if (binding.preset === "vonageSms" && request.preset === binding.preset) {
    const { apiKeyRef, apiSecretRef, sender } = binding.config;
    const {
      from,
      to,
      text,
      type,
      "status-report-req": report,
    } = request.fields;
    if (
      request.url !== vonageEndpoint ||
      request.auth.scheme !== "BASIC" ||
      request.auth.username !== apiKeyRef ||
      request.auth.password !== apiSecretRef ||
      from !== sender.slice(1) ||
      to !== recipient.slice(1) ||
      report !== "true"
    )
      return;
    return {
      url: vonageEndpoint,
      refs: [apiKeyRef, apiSecretRef],
      form: ([key, secret]: string[]) => ({
        authorization: basic(
          vonageWebhookSettings.shape.apiKey.parse(key),
          secret,
        ),
        body: new URLSearchParams({
          from,
          to,
          text,
          type,
          "status-report-req": report,
        }).toString(),
      }),
    };
  }
  if (binding.preset === "unifonicSms" && request.preset === binding.preset) {
    const { accountId, senderId, appSidRef } = binding.config;
    const { SenderID, Recipient, Body } = request.fields;
    if (
      request.url !== unifonicEndpoint ||
      request.accountId !== accountId ||
      request.appSidRef !== appSidRef ||
      SenderID !== senderId ||
      Recipient !== recipient.slice(1)
    )
      return;
    return {
      url: unifonicEndpoint,
      refs: [appSidRef],
      form: ([appSid]: string[]) => ({
        authorization: undefined,
        body: encodeUnifonicForm({ SenderID, Recipient, Body }, appSid),
      }),
    };
  }
}

function unknown(): OutboundResult {
  return { state: "OUTCOME_UNKNOWN", attempts: 1 };
}

/** Bind once per connection. Supply as SmsDispatch.send alongside the
 * outbox's transaction-scoped authorizeSend. dispatchSms runs that gate
 * first on every attempt. Pass its original request through unchanged.
 * The outbox owns the durable idempotency claim. */
export function createNativeSmsSend(
  input: NativeSmsBinding,
  transport: NativeSmsTransport,
): (request: SendRequest) => Promise<OutboundResult> {
  const parsed = bindingSchema.safeParse(input);
  if (!parsed.success || typeof transport?.resolveSecret !== "function")
    throw new TypeError("Invalid native SMS transport binding");
  const binding = parsed.data;
  const { tenantId, connectionId } = binding.config;
  const {
    identity: { id: provider },
    outbound,
  } = customHttpPresets[binding.preset];
  const { timeoutMs, maxRequestBytes, maxResponseBytes } = outbound;
  const { resolve = defaultResolveDns } = transport;

  return async (request) => {
    const controller = new AbortController();
    const signal = transport.signal
      ? AbortSignal.any([controller.signal, transport.signal])
      : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let dispatcher: ReturnType<typeof pinnedDispatcher> | undefined;
    const deadline = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
    async function attempt(): Promise<OutboundResult> {
      signal.throwIfAborted();
      const prepared = prepare(binding, request);
      if (!prepared) return unknown();
      const url = validateUrl(prepared.url);
      const [pin] = await resolveAndValidate(url.hostname, (host) =>
        resolve(host, signal),
      );
      signal.throwIfAborted();
      const credentials = await Promise.all(
        prepared.refs.map(async (reference) => {
          const value = await transport.resolveSecret({
            tenantId,
            connectionId,
            provider,
            reference,
            signal,
          });
          if (
            typeof value !== "string" ||
            !/^[!-~]{1,4096}$/u.test(value) ||
            /^secret:\/\//iu.test(value)
          )
            throw new Error("Unavailable SMS credential");
          return value;
        }),
      );
      signal.throwIfAborted();
      const { authorization, body } = prepared.form(credentials);
      if (Buffer.byteLength(body) > maxRequestBytes) return unknown();
      dispatcher = pinnedDispatcher(pin, signal);
      const init: RequestInit = {
        method: "POST",
        credentials: "omit",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
          ...(authorization && { Authorization: authorization }),
        },
        body,
        signal,
      };
      const response = await fetchOnceWithPool(
        url,
        init,
        dispatcher,
        transport.fetch,
      );
      const { status } = response;
      if (
        signal.aborted ||
        response.redirected ||
        status < 200 ||
        (status >= 300 && status < 400)
      ) {
        cancelResponseBody(response);
        return unknown();
      }
      const bytes = await readBoundedBytes(
        response,
        maxResponseBytes,
        () => new Error("Oversized SMS response"),
      );
      signal.throwIfAborted();
      const raw = UTF8_FATAL_DECODER.decode(bytes);
      const ambiguous = [408, 409, 421, 425].includes(status) || status >= 500;
      // Preserve integer tokens for Unifonic and provable Vonage part IDs
      // even if the overall outcome is uncertain.
      return {
        attempts: 1,
        status,
        state: ambiguous ? "OUTCOME_UNKNOWN" : response.ok ? "SENT" : "FAILED",
        body:
          binding.preset === "unifonicSms"
            ? raw
            : raw
              ? JSON.parse(raw)
              : undefined,
      };
    }
    try {
      return await Promise.race([attempt(), deadline]);
    } catch {
      // Network, parser and resolver errors can contain credentials or PII.
      return unknown();
    } finally {
      clearTimeout(timer);
      controller.abort();
      await dispatcher?.destroy();
    }
  };
}
