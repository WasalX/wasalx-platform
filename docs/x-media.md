# X outbound media

[The upload protocol](../packages/connectors/src/x/media.ts) has no default transport, credentials, delivery worker, persistence, or activation. [Synthetic tests](../tests/x-media.test.mjs) cover the protocol. App access, account entitlements, billing, upload acceptance, and live delivery remain unverified.

## Server integration

1. Resolve a fresh `XMediaGrant` from the approved dispatch and an independent `XMediaAsset` from the authorized conversation-to-asset link. Both must identify the same tenant, connection, X account, canonical conversation, asset and media object. Require subscription verification, metering approval, `users.read`, `tweet.read`, `media`, and the route's write scopes. A private reply to a mention uses the DM conversation and scopes.
2. Project the clean [MediaService](../packages/core/src/media.ts) record to `id`, `tenantId`, `sha256`, `mimeType`, `byteSize`, `expiresAt` and `scanState`. Resolve bytes from protected storage. The shared ingest boundary verifies MIME and scans the bytes. Upload snapshots them and verifies the exact size and digest. Require separately verified duration in milliseconds for MP4. Keep video disabled where that evidence is unavailable.
3. Call `uploadXMedia(grant, asset, bytes, transport)` once under a claimed dispatch. Supply an authenticated server transport pinned to the X API origin and the exact tenant, connection and verified user. Send JSON when a body is present. Honor the abort signal, reject redirects and disable automatic retries. Never log payloads, identifiers returned by X, or credentials.
4. Persist the returned receipt in protected tenant storage under the dispatch claim. Never accept grants, asset records, receipts, media IDs or URLs from clients or message metadata. Receipts are trusted server state, with no signature. Apply asset privacy and deletion controls, discard superseded receipts and expire at the earliest provider, asset or 24-hour deadline. Timestamps are UTC epoch milliseconds.
5. For `processing`, schedule one `checkXMedia(grant, asset, receipt, transport)` at or after `checkAt`. Reauthorize and atomically replace the prior receipt on every check. Only `ready` can pass `xMediaForDispatch(grant, asset, receipt)`. Supply its `target` to the trusted dispatcher and its `attachment` as the sole canonical attachment. Revalidate immediately before sending under the uploading account.
6. Stop on rejected or unknown outcomes. Reconcile ambiguous writes before any new attempt. A failed status read must never restart an upload.

## Protocol limits

| Media           | Direct message        | Public reply              | Upload                                   |
| --------------- | --------------------- | ------------------------- | ---------------------------------------- |
| JPEG, PNG, WebP | `dm_image`            | `tweet_image`             | Simple up to 5 MB                        |
| GIF             | `dm_gif`              | `tweet_gif`               | Simple up to 5 MB, chunked through 15 MB |
| MP4             | `dm_video`, 0.5–140 s | `tweet_video`, 0.5–1200 s | Chunked within the shared 50 MB cap      |

Use [simple upload](https://docs.x.com/x-api/media/upload-media.md) or [initialize](https://docs.x.com/x-api/media/initialize-media-upload.md), [append](https://docs.x.com/x-api/media/append-media-upload.md) sequential 4 MB segments and [finalize](https://docs.x.com/x-api/media/finalize-media-upload.md). Every operation requires HTTP 200 with bounded JSON and unambiguous success. Require explicit initial expiry, append expiry, positive processing delay when pending, and explicit processing success for video. Only [status](https://docs.x.com/x-api/media/get-media-upload-status.md) uses the command query. X may enforce further [format and account limits](https://docs.x.com/x-api/media/introduction.md) at upload and attachment. The [DM contract](https://docs.x.com/x-api/direct-messages/manage/integrate.md) requires a single attachment from the authenticated user within 24 hours.
