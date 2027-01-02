import { createHash } from "node:crypto";
import { z } from "zod";
import {
  detectedMime,
  maximumMediaBytes,
  normalizeMediaMime,
  safeMediaFilename,
} from "../../../core/src/media.js";
import type { CanonicalMessage } from "../../../core/src/messaging-contract.js";
import type { ConnectorConnectionContext } from "../slack/index.js";
import { ProviderError } from "../types.js";
import { invalidRequest } from "./canonical.js";

// https://core.telegram.org/bots/api#sending-files (cloud Bot API)
const limits = { photo: 10_000_000, document: 50_000_000 };
const verified = z.strictObject({
  tenantId: z.string(),
  connectionId: z.string(),
  messageId: z.string(),
  conversationId: z.string(),
  chatId: z.string(),
  threadExternalId: z.string().optional(),
  attachmentIndex: z.literal(0),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.int().positive(),
  scanState: z.literal("CLEAN"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  bytes: z.instanceof(Uint8Array),
});

/** Bind once per dispatch to the locked route, recipient, message and first
 * attachment. The worker must verify ownership and expiry before returning
 * the CLEAN record and its bytes. No caller-selected storage key is accepted. */
export type TelegramOutboundUpload = Readonly<{
  signal: AbortSignal;
  load(signal: AbortSignal): Promise<z.infer<typeof verified> | null>;
}>;

function unavailable() {
  return new ProviderError(
    "Telegram upload could not be verified",
    false,
    "TELEGRAM_UPLOAD_UNVERIFIED",
  );
}

async function load(upload: TelegramOutboundUpload, timeoutMs: number) {
  const timer = new AbortController();
  const signal = AbortSignal.any([upload.signal, timer.signal]);
  const deadline = setTimeout(() => timer.abort(), timeoutMs);
  let cancel!: () => void;
  const cancelled = new Promise<null>((resolve) => {
    cancel = () => resolve(null);
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    // A late read must never resume a send after the lock has been released.
    const value = await Promise.race([cancelled, upload.load(signal)]);
    signal.throwIfAborted();
    return verified.parse(value);
  } catch {
    // Storage and schema errors can contain paths, names, tokens or file data.
    throw unavailable();
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener("abort", cancel);
  }
}

export async function telegramUpload(
  upload: TelegramOutboundUpload | undefined,
  scope: Readonly<ConnectorConnectionContext>,
  input: CanonicalMessage,
  kind: keyof typeof limits,
  fields: Record<string, unknown>,
  timeoutMs: number,
) {
  const { fileName, mimeType, sizeBytes } = input.mediaAttachments![0];
  if (
    !upload ||
    !(upload.signal instanceof AbortSignal) ||
    !fileName ||
    fileName === "." ||
    /[":\p{Cs}\p{Zl}\p{Zp}]/u.test(fileName) ||
    safeMediaFilename(fileName) !== fileName ||
    !mimeType ||
    normalizeMediaMime(mimeType) !== mimeType ||
    (kind === "photo"
      ? mimeType !== "image/jpeg" && mimeType !== "image/png"
      : !mimeType.startsWith("application/")) ||
    !sizeBytes ||
    !(sizeBytes <= Math.min(limits[kind], maximumMediaBytes(mimeType)))
  )
    throw invalidRequest();

  const file = await load(upload, timeoutMs);
  if (
    file.tenantId !== scope.tenantId ||
    file.connectionId !== scope.connectionId ||
    file.messageId !== input.id ||
    file.conversationId !== input.conversationId ||
    file.chatId !== fields.chat_id ||
    file.threadExternalId !== input.threadExternalId ||
    file.fileName !== fileName ||
    file.mimeType !== mimeType ||
    file.sizeBytes !== sizeBytes ||
    file.bytes.byteLength !== sizeBytes
  )
    throw unavailable();

  // Copy only this view (including Buffer slices) before verifying and sending it.
  const bytes = new Uint8Array(file.bytes);
  if (
    detectedMime(bytes) !== mimeType ||
    createHash("sha256").update(bytes).digest("hex") !== file.sha256
  )
    throw unavailable();
  const form = new FormData();
  for (const [name, value] of Object.entries(fields))
    form.set(name, typeof value === "string" ? value : JSON.stringify(value));
  form.set(kind, new Blob([bytes], { type: mimeType }), fileName);
  return form;
}
