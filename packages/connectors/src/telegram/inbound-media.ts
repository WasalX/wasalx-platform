import { z } from "zod";
import {
  mediaDownloader,
  mediaLimit,
  requireMedia,
  scope,
  type MediaDependencies,
} from "../inbound-media.js";
import { TELEGRAM_API_BASE } from "./index.js";
import {
  TelegramCredentialSchema,
  TelegramInstallationSchema,
} from "./setup.js";

const binding = scope.extend(TelegramInstallationSchema.shape);
const fileId = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/u);
const CLOUD_FILE_LIMIT = 20_000_000;
const getFile = z.object({
  ok: z.literal(true),
  error_code: z.never().optional(),
  result: z.object({
    file_id: fileId,
    file_unique_id: fileId,
    file_size: z.int().positive().max(CLOUD_FILE_LIMIT),
    file_path: z
      .string()
      .regex(/^[a-z]+\/file_\d{1,32}(?:\.[A-Za-z0-9]{1,16})?$/u),
  }),
});
const folders = {
  IMAGE: "photos",
  AUDIO: "music",
  VIDEO: "videos",
  DOCUMENT: "documents",
};

/** Only cloud Bot API paths are accepted. The caller must send bytes through MediaService. */
export function createTelegramMediaDownloader(
  config: unknown,
  deps: MediaDependencies,
) {
  return mediaDownloader(
    "telegram",
    config,
    binding,
    deps,
    async ({ binding, message, attachment, http, credential }) => {
      const id = fileId.parse(attachment.providerMediaId);
      const { conversationId: chat, externalId } = message;
      const { type, metadata } = attachment;
      const voice = metadata?.voice === true;
      requireMedia(
        message.mediaAttachments?.length === 1 &&
          Object.hasOwn(folders, type) &&
          /^[1-9]\d{0,15}$/u.test(message.sender.value) &&
          Number(message.sender.value) < 2 ** 52 &&
          message.sender.value !== binding.botId &&
          /^-?[1-9]\d{0,15}$/u.test(chat) &&
          Math.abs(Number(chat)) < 2 ** 52 &&
          /^[1-9]\d{0,9}$/u.test(externalId) &&
          Number(externalId) <= 2 ** 31 - 1 &&
          (metadata?.voice === undefined || (voice && type === "AUDIO")),
      );
      const folder = voice ? "voice" : folders[type as keyof typeof folders];
      // PhotoSize carries no MIME; voice notes may also omit the optional field.
      const fallback =
        type === "IMAGE" ? "image/jpeg" : voice ? "audio/ogg" : "";
      const { mimeType } = mediaLimit(
        attachment.mimeType ?? fallback,
        attachment,
      );
      requireMedia((attachment.sizeBytes ?? 0) <= CLOUD_FILE_LIMIT);
      const token = TelegramCredentialSchema.parse(
        await credential(),
      ).accessToken;
      requireMedia(token.startsWith(binding.botId + ":"));
      const { result } = getFile.parse(
        await http.metadata(
          new URL(`${TELEGRAM_API_BASE}/bot${token}/getFile`),
          new URLSearchParams({ file_id: id }),
        ),
      );
      requireMedia(
        result.file_id === id &&
          result.file_path.startsWith(folder + "/") &&
          (attachment.mimeType !== undefined ||
            (voice ? /\.og[ag]$/iu : /\.jpe?g$/iu).test(result.file_path)),
      );
      return http.file(
        new URL(`${TELEGRAM_API_BASE}/file/bot${token}/${result.file_path}`),
        mimeType,
        result.file_size,
        attachment,
      );
    },
  );
}
