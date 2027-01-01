import { z } from "zod";
import {
  mediaDownloader,
  mediaLimit,
  requireMedia,
  scope,
  type MediaDependencies,
} from "../inbound-media.js";
import { SLACK_API_BASE } from "./index.js";
import {
  SlackIdentitySchema,
  SlackAuthTestSchema,
  SlackBotTokenSchema,
} from "./oauth.js";

const installation = scope.extend({
  ...SlackIdentitySchema.shape,
  secretReference: z.string().max(512),
});
const grant = z.strictObject({ accessToken: SlackBotTokenSchema });
const success = z.object({ ok: z.literal(true), error: z.never().optional() });
const auth = SlackAuthTestSchema.extend(success.shape);
const shares = z.record(
  z.string(),
  z.array(
    z.object({
      ts: z.string(),
      thread_ts: z.string().optional(),
      team_id: z.string().optional(),
    }),
  ),
);
const info = success.extend({
  file: z.object({
    id: z.string(),
    mode: z.literal("hosted"),
    is_external: z.literal(false),
    file_access: z.literal("visible").optional(),
    is_tombstoned: z.literal(false).optional(),
    external_type: z.literal("").optional(),
    external_url: z.never().optional(),
    mimetype: z.string().max(256),
    size: z.int().positive(),
    shares: z.object({ private: shares.optional(), public: shares.optional() }),
    url_private_download: z.string().max(2048),
  }),
});

// A private URL may be supplied by a remote app. Check the raw, canonical
// spelling as well as the origin and the workspace/file pair before auth.
function downloadUrl(raw: string, team: string, id: string) {
  const url = new URL(raw);
  const prefix = `/files-pri/${team}-${id}/download/`;
  const leaf = decodeURIComponent(url.pathname.slice(prefix.length));
  requireMedia(
    url.protocol === "https:" &&
      url.host === "files.slack.com" &&
      raw === url.origin + url.pathname &&
      url.pathname.startsWith(prefix) &&
      leaf.trim() &&
      leaf !== "." &&
      leaf !== ".." &&
      !/[\\/%:?#\p{C}]/u.test(leaf),
  );
  return url;
}

/** Requires a verified installation with files:read. Bytes still require MediaService ingestion. */
export function createSlackMediaDownloader(
  config: unknown,
  deps: MediaDependencies,
) {
  return mediaDownloader(
    "slack",
    config,
    installation,
    deps,
    async ({ binding, message, attachment, http, credential }) => {
      const { teamId, botUserId } = binding;
      const {
        conversationId: channel,
        externalId: ts,
        threadExternalId: thread,
      } = message;
      const id = attachment.providerMediaId!;
      const timestamp = /^[1-9]\d{0,10}\.\d{1,6}$/u;
      requireMedia(
        /^F[A-Z0-9]{1,63}$/u.test(id) &&
          /^[CDG][A-Z0-9]{1,63}$/u.test(channel) &&
          message.metadata?.teamId === teamId &&
          message.metadata.channelId === channel &&
          SlackIdentitySchema.shape.botUserId.safeParse(message.sender.value)
            .success &&
          message.sender.value !== botUserId &&
          timestamp.test(ts) &&
          (!thread || timestamp.test(thread)) &&
          ["FILE", "AUDIO", "IMAGE", "VIDEO"].includes(attachment.type),
      );
      const token = grant.parse(await credential()).accessToken;
      const identity = auth.parse(
        await http.metadata(
          new URL(`${SLACK_API_BASE}/auth.test`),
          new URLSearchParams(),
          token,
        ),
      );
      requireMedia(
        identity.team_id === teamId && identity.user_id === botUserId,
      );
      const { file } = info.parse(
        await http.metadata(
          new URL(`${SLACK_API_BASE}/files.info`),
          new URLSearchParams({ file: id }),
          token,
        ),
      );
      const shared = [file.shares.public, file.shares.private].some((group) =>
        group?.[channel]?.some(
          (share) =>
            share.ts === ts &&
            (share.team_id === undefined || share.team_id === teamId) &&
            (share.thread_ts ?? ts) === (thread ?? ts),
        ),
      );
      requireMedia(file.id === id && shared);
      const { mimeType } = mediaLimit(file.mimetype, attachment);
      return http.file(
        downloadUrl(file.url_private_download, teamId, id),
        mimeType,
        file.size,
        attachment,
        token,
      );
    },
  );
}
