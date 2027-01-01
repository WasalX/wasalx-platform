import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { customHttpPresets } from "../custom-http/presets.js";
import { ProviderError } from "../types.js";

export const signingSettings = z.strictObject({
  keyId: z.string().regex(/^webhooks_sharedkey_[a-zA-Z0-9]{26}$/u),
  algorithm: z.enum(["HMAC_SHA256", "HMAC_SHA1"]),
});

const envelope = z.strictObject({
  method: z.literal("POST"),
  requestTarget: z.string(),
  rawBody: z.union([z.string(), z.instanceof(Uint8Array)]),
});
export type TwilioWebhook = z.input<typeof envelope>;

// Provisioned by the trusted route binding. Never reconstruct this from Host,
// forwarding headers, a parsed query, or any URL submitted in the payload.
export function publicCallback(value: string) {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    z.regexes.domain.test(url.hostname) &&
    !url.hostname.endsWith(".localhost") &&
    !url.hostname.endsWith(".local") &&
    value === url.origin + url.pathname + url.search &&
    !/%(?![\da-f]{2})/iu.test(value)
  );
}

export function target(url: string) {
  return url.slice(new URL(url).origin.length);
}

function decodeForm(body: string) {
  // URLSearchParams accepts malformed percent escapes and replaces invalid
  // UTF-8. Reject these before any conversion into signed name/value pairs.
  const fields: Record<string, string> = Object.create(null);
  const seen = new Set<string>();
  for (const pair of body.replaceAll("+", " ").split("&")) {
    const equals = pair.indexOf("=");
    if (equals <= 0) return;
    const key = decodeURIComponent(pair.slice(0, equals));
    const normalized = key.toLowerCase();
    if (!/^[A-Za-z][A-Za-z0-9_.-]*$/u.test(key) || seen.has(normalized)) return;
    seen.add(normalized);
    fields[key] = decodeURIComponent(pair.slice(equals + 1));
  }
  return fields;
}

type SigningScope = {
  tenantId: string;
  connectionId: string;
  accountSid: string;
  keyId?: string;
};
export type ResolveTwilioSigningKey = (
  scope: Readonly<SigningScope>,
) => Promise<(SigningScope & { secret: string }) | undefined>;

export async function signedTwilioForm(
  config: SigningScope & {
    inboundUrl: string;
    statusCallbackUrl: string;
    signing?: z.infer<typeof signingSettings>;
  },
  resolveSigningKey: ResolveTwilioSigningKey,
  payload: unknown,
  headers: Headers,
) {
  const parsed = envelope.safeParse(payload);
  const signature = headers.get("X-Twilio-Signature");
  const contentType = headers.get("Content-Type");
  if (
    !parsed.success ||
    !signature ||
    signature.length > 44 ||
    !contentType ||
    !/^application\/x-www-form-urlencoded(?:\s*;\s*charset=(?:"utf-8"|utf-8))?$/iu.test(
      contentType,
    ) ||
    headers.has("Content-Encoding")
  )
    return;
  const { requestTarget, rawBody } = parsed.data;
  const url = [config.inboundUrl, config.statusCallbackUrl].find(
    (candidate) => target(candidate) === requestTarget,
  );
  const { tenantId, connectionId, accountSid, signing } = config;
  const settings = signing
    ? `key=${signing.keyId},algorithm=${signing.algorithm}`
    : null;
  if (
    !url ||
    headers.get("X-Twilio-Webhooks-Signature-Settings") !== settings ||
    Buffer.byteLength(rawBody) >
      customHttpPresets.twilioSms.inbound.maxBodyBytes
  )
    return;

  let fields;
  try {
    const raw =
      typeof rawBody === "string"
        ? rawBody
        : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            rawBody,
          );
    if (/\p{Surrogate}/u.test(raw)) return;
    fields = decodeForm(raw);
  } catch (error) {
    if (error instanceof URIError || error instanceof TypeError) return;
    throw error;
  }
  if (!fields || fields.AccountSid !== accountSid) return;

  const keyId = signing?.keyId;
  let key;
  try {
    key = await resolveSigningKey({
      tenantId,
      connectionId,
      accountSid,
      keyId,
    });
  } catch {
    throw new ProviderError(
      "SMS signing key unavailable",
      false,
      "SMS_KEY_UNAVAILABLE",
    );
  }
  if (
    !key ||
    key.tenantId !== tenantId ||
    key.connectionId !== connectionId ||
    key.accountSid !== accountSid ||
    key.keyId !== keyId ||
    typeof key.secret !== "string" ||
    !key.secret.trim()
  )
    return;

  // https://www.twilio.com/docs/usage/webhooks/webhooks-security
  const algorithm = signing?.algorithm === "HMAC_SHA256" ? "sha256" : "sha1";
  const mac = createHmac(algorithm, key.secret).update(url);
  for (const name of Object.keys(fields).sort())
    mac.update(name).update(fields[name]);
  const expected = Buffer.from(mac.digest("base64"));
  const actual = Buffer.from(signature);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
    return;
  return { fields, inbound: url === config.inboundUrl };
}
