import { z } from "zod";
import { normalizeUiErrorCode } from "../../lib/ui-error";
import type { SmsStageRequest } from "../../packages/connectors/src/sms/staging";
import {
  MessagingStageReceipt,
  StageMessagingConnection,
} from "../../packages/core/src/messaging-providers";
import {
  createSmsOptOutClassifier,
  normalizeSmsE164,
  SMS_PROVIDER_IDS,
} from "../../packages/core/src/sms";

const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;
const authority = z.strictObject({
  workspaceKey: z.string().regex(/\S/u),
  provider: z.literal("sms"),
  revision: z.string().regex(/\S/u),
  authorized: z.literal(true),
});

type Receipt = { connectionId: string; version: number };
export type SmsStageInput = {
  provider: SmsStageRequest["provider"];
  name: string;
  operationId: string;
};

export type SmsSetupProps = {
  workspaceKey: string;
  access: z.output<typeof authority>;
  mutationHeaders: Record<string, string>;
  onStage: (input: SmsStageInput) => Promise<Receipt>;
  onRecover: (input: SmsStageInput) => Promise<Receipt>;
  onActivate: (
    input: SmsStageRequest,
    signal: AbortSignal,
  ) => Promise<Receipt & { state: "ACTIVE" }>;
  onChanged: () => void;
};

export function authorized(props: SmsSetupProps) {
  return (
    authority.safeParse(props.access).success &&
    props.access.workspaceKey === props.workspaceKey &&
    [props.onStage, props.onRecover, props.onActivate, props.onChanged].every(
      (fn) => typeof fn === "function",
    )
  );
}

export const stageReceipt = MessagingStageReceipt.extend({
  version: z.literal(1),
});
export function confirmed(stage: Receipt, result: unknown) {
  return z
    .strictObject({
      connectionId: z.literal(stage.connectionId),
      // Reservation and activation each advance the connection once.
      version: z.literal(stage.version + 2),
      state: z.literal("ACTIVE"),
    })
    .safeParse(result).success;
}

export const secretFields = ["token", "hmacKey", "apiKey"];
export type Field =
  | "name"
  | "sender"
  | "accountSid"
  | "accountId"
  | "senderId"
  | "keyId"
  | "apiKey"
  | "token"
  | "hmacKey"
  | "keywords";

type Selection = Pick<SmsStageInput, "name" | "provider">;
type Parsed =
  | { fields: Set<Field> }
  | { selection: Selection; request: (stage: Receipt) => SmsStageRequest };

// The connector owns the final checks. Only its type can cross into the browser
// because the staging implementation depends on Node and provider transports.
export function parseSmsForm(data: FormData, provider: string): Parsed {
  const fields = new Set<Field>();
  const read = (key: Field) => String(data.get(key) ?? "");
  const name = read("name").trim();
  if (
    !StageMessagingConnection.shape.name.safeParse(name).success ||
    name.includes("://")
  )
    fields.add("name");
  const sender = normalizeSmsE164(read("sender"));
  if (!sender) fields.add("sender");

  const token = read("token");
  if (!/^[!-~]{16,4096}$/u.test(token) || token.includes("://"))
    fields.add("token");
  const algorithm = data.get("algorithm");
  const signed = provider === twilio && !!algorithm;
  const secrets = fields.has("token") ? [] : [token];
  const hmacKey = read("hmacKey");
  if (provider !== twilio || signed) {
    if (
      provider === unifonic
        ? !/^[A-Za-z0-9._~+/=-]{16,256}$/u.test(hmacKey)
        : hmacKey.length < 16 ||
          hmacKey.length > (signed ? 4096 : 512) ||
          hmacKey.trim() !== hmacKey ||
          /[\p{Cc}\p{Cf}\p{Cs}]|:\/\//u.test(hmacKey) ||
          new TextEncoder().encode(hmacKey).length > 4096
    )
      fields.add("hmacKey");
    else secrets.push(hmacKey);
  }
  const apiKey = read("apiKey");
  if (provider === vonage) {
    if (!/^[a-zA-Z0-9]{8}$/u.test(apiKey)) fields.add("apiKey");
    else secrets.push(apiKey);
  }
  if (hmacKey && token === hmacKey) fields.add("hmacKey");

  const accountSid = read("accountSid");
  const keyId = read("keyId");
  const accountId = read("accountId");
  const senderId = read("senderId");
  if (provider === twilio) {
    if (!/^AC[\da-fA-F]{32}$/u.test(accountSid)) fields.add("accountSid");
    if (
      signed &&
      (!/^webhooks_sharedkey_[a-zA-Z0-9]{26}$/u.test(keyId) ||
        (algorithm !== "HMAC_SHA256" && algorithm !== "HMAC_SHA1"))
    )
      fields.add("keyId");
  } else if (provider === unifonic) {
    if (!/^[\w-]{1,128}$/u.test(accountId)) fields.add("accountId");
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,9}[A-Za-z0-9])?$/u.test(senderId))
      fields.add("senderId");
  }

  const words = (provider === unifonic ? "" : read("keywords"))
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  try {
    createSmsOptOutClassifier(words);
    if (words.some((word) => word.includes("://"))) fields.add("keywords");
  } catch {
    fields.add("keywords");
  }
  // Refuse pasted credentials in labels (including the recovery input) and settings.
  for (const key of [
    "name",
    "sender",
    "accountSid",
    "keyId",
    "accountId",
    "senderId",
    "keywords",
  ] as const)
    if (secrets.some((secret) => read(key).includes(secret))) fields.add(key);
  if (sender && secrets.some((secret) => sender.includes(secret)))
    fields.add("sender");
  if (!sender || fields.size) return { fields };

  const settings = {
    sender,
    ...(words.length && { additionalOptOutKeywords: words }),
  };
  function reservation({ connectionId, version }: Receipt) {
    return { connectionId, expectedVersion: version };
  }
  if (provider === twilio) {
    const signing =
      algorithm === "HMAC_SHA256" || algorithm === "HMAC_SHA1"
        ? ({ algorithm, keyId } as const)
        : undefined;
    return {
      selection: { provider, name },
      request: (stage) => ({
        ...reservation(stage),
        provider,
        configuration: { ...settings, accountSid, ...(signing && { signing }) },
        credentials: { token, ...(signing && { hmacKey }) },
      }),
    };
  }
  if (provider === vonage)
    return {
      selection: { provider, name },
      request: (stage) => ({
        ...reservation(stage),
        provider,
        configuration: { ...settings, signedWebhooks: "HMAC_SHA256" },
        credentials: { token, apiKey, hmacKey },
      }),
    };
  if (provider === unifonic)
    return {
      selection: { provider, name },
      request: (stage) => ({
        ...reservation(stage),
        provider,
        configuration: { sender, accountId, senderId },
        credentials: { token, hmacKey },
      }),
    };
  return { fields: new Set(["sender"]) };
}

export async function submitSms(
  props: SmsSetupProps,
  parsed: Extract<Parsed, { selection: Selection }>,
  recovered: Receipt | undefined,
  signal: AbortSignal,
) {
  if (!authorized(props) || signal.aborted) return;
  let stage = recovered;
  if (!stage) {
    const input = Object.freeze({
      ...parsed.selection,
      operationId: crypto.randomUUID(),
    });
    try {
      stage = stageReceipt.parse(await props.onStage(input));
    } catch (error) {
      const code = normalizeUiErrorCode(error);
      if (
        [
          "VALIDATION_ERROR",
          "PLAN_LIMIT_REACHED",
          "FORBIDDEN",
          "UNAUTHENTICATED",
          "REAUTHENTICATION_REQUIRED",
          "RATE_LIMITED",
        ].includes(code)
      )
        return { phase: "rejected", code } as const;
      return { phase: "lost", input } as const;
    }
  }
  if (signal.aborted || !authorized(props)) return;
  try {
    const result = await props.onActivate(parsed.request(stage), signal);
    if (confirmed(stage, result)) return { phase: "active" } as const;
  } catch {
    // A lost activation response may have consumed the one-use reservation.
  }
  return { phase: "uncertain" } as const;
}
