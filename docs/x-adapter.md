# X canonical messaging adapter

Use [createXInboundRuntime](../packages/connectors/src/x/runtime.ts) for each inbound request. It creates a fresh `MessagingAdapterRegistry` for one tenant and connection. The registry keys by provider, so sharing one across accounts would misroute messages. The lower-level [adapter](../packages/connectors/src/x/index.ts) supports isolated fixtures and separately authorized dispatch.

## Revision capabilities

Setup advertises OAuth without messaging permissions. For publication and refresh, first match the current server approval, account, scopes and subscription to the pinned tenant, connection and revision. Then use [`xApprovedCapabilities({ scopes, subscription, meteredApproved, subscriptionVerified })`](../packages/core/src/messaging-providers.ts) for the capability snapshot. Supply `{ model: "XAA", events }` or an explicitly verified legacy `{ model: "AAA" }`. A missing subscription fails closed. The approved adapter returns the same snapshot via `xChannelCapabilities(input)`. Never infer authorization from snapshot equality alone. Different accounts, event lists and write scopes can produce identical flags.

## Access and availability

[X Activity (XAA)](https://docs.x.com/x-api/activity/introduction.md) requires user consent for all three supported subscriptions, including notifications about public Posts. Check app entitlement, [metering](https://docs.x.com/x-api/getting-started/pricing), account authorization and each active subscription independently. Each delivered Post event can incur a charge. [Synthetic registry tests](../tests/x-activity.test.mjs) establish no live access, billing approval or webhook registration.

- Use `access.mode: "simulation"` only with isolated fixtures. Inbound messages carry `metadata.simulation`. Simulation never invokes the send transport.
- Approved mode requires trusted, current `meteredApproved`, `subscriptionVerified`, `tweet.read` and `users.read`. For XAA, set `access.subscribedEventTypes` to a nonempty list of distinct verified event types for this app, account and webhook. The same list selects XAA fixtures in simulation. Never read grants, signing keys or reply targets from client input. Disable the binding on expiry or revocation until reverified.
- In the lower-level adapter only, omitting the list selects deprecated [Account Activity (AAA)](https://docs.x.com/x-api/account-activity/introduction) only. Preserve this setting only on verified legacy connections. Neither mode accepts the other's envelope. Never fall back to AAA when an XAA grant fails.
- The [Account Activity quickstart](https://docs.x.com/x-api/account-activity/quickstart) requires Read, Write and Direct Messages permission and three-legged OAuth 1.0a for subscriptions. The [subscription reference](https://docs.x.com/x-api/account-activity/create-subscription) also lists OAuth 2.0 user tokens. Verify an actual subscription separately before marking it active. Webhook management needs an app-only token.
- Use [OAuth 2.0 Authorization Code with PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), S256 and state. Request `offline.access` only for refresh. Resolve BYO app secrets from tenant-bound `secret://` references server-side. OAuth lifecycle, webhook registration, revocation handling and storage belong to the host.

## Server binding and health

The host resolves the active route, authorizes the tenant and supplies `XInboundOptions.binding` independently of request content. Pin the provider and channel, route ID and version, connection revision ID and version, X app ID, signing kind, and [OAuth grant](x-oauth.md) with its own revision, tenant, connection, account, client, mode and scopes. Preserve versions as decimal strings. Select `{ model: "AAA" }` explicitly for verified legacy installations or `{ model: "XAA", events: [...] }` for verified subscriptions. Missing or invalid subscriptions block the runtime.

Supply a deadline-bound request signal and a server-only `resolveEvidence` callback. Read the current binding, route ownership, app entitlement, metering approval, account consent, subscription verification and resolved app signing key together. Return the earliest expiry in Unix milliseconds as `expiresAt`. Return `null` if any evidence is unavailable. Resolve only the app key through the host's typed secret owner. Keep user access and refresh tokens out of ingress. The host owns secret storage, route resolution, activation and persistence.

A blocked factory returns only `status` and a stable `reason`. On success, use `registry.getCanonical("x")` for deliveries and `health()` for a fresh diagnostic. Healthy diagnostics contain only status, subscription model and the adapter's grant-aware capability projection. The registry snapshot grants no send permission, including private replies to public Posts. The runtime checks current evidence again for each CRC, verification, normalization and health check. The [runtime tests](../tests/x-runtime.test.mjs) use synthetic evidence only.

## Inbound

Follow the [webhook guide](https://docs.x.com/x-api/webhooks/quickstart). On HTTPS GET pass the original `URLSearchParams` and `Headers` to `await runtime.crcResponse(query, headers)`. Return its JSON with HTTP 200 or reject a null result. Supply `signing.kind` and resolved `signing.secret`. For `oauth2` use the app client secret and `X-Twitter-Webhooks-Signature-OAuth2`. For legacy `oauth1` use the consumer secret and `X-Twitter-Webhooks-Signature`. Keep the delegated user access token inside the injected transport. The signed nonce and 48-character token check protect against signing arbitrary data.

On POST pass an unmodified `Uint8Array` or Node `Buffer` (up to 2,000,000 bytes) and `Headers` to the canonical methods. Normalization independently authenticates every delivery. Route non-message events such as revocations and deletion notices to their own handlers. Persist replay protection by tenant, connection and message ID before triggering side effects. X may redeliver a signed event. Raw external IDs alone do not distinguish DMs and Posts.

For [XAA deliveries](https://docs.x.com/x-api/activity/event-payloads.md), the signed `data.filter.user_id` must equal the bound account. Subscription tags and delivery IDs grant no access. Use the same canonical message ID across retries, legacy cutover and overlapping mention and reply notifications.

| Subscribed event      | Required evidence                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dm.received`         | `dm.read` in approved mode and unencrypted message-create events addressed to the account. Encrypted X Chat is unsupported.                       |
| `post.mention.create` | Account ID in mention entities, including long-form Post entities. Legacy AAA requires an explicit mention too.                                   |
| `post.reply.create`   | Direct parent Post ID and parent author. A deeper reply to another author must also mention the account. The optional expanded parent must agree. |

Verified public Posts become `COMMENT` messages in the existing mention conversation. The incoming Post ID is `commentId`. The immediate parent is `replyToExternalId`, even when the thread root differs. Require one matching author expansion with `protected: false`. Reposts, unsupported references, restricted visibility and ambiguous [media expansions](https://docs.x.com/x-api/fundamentals/expansions.md) fail closed. Only referenced media keys and types survive. An inbound key cannot authorize an [outbound upload](x-media.md). Treat message content and IDs as personal data under the host's tenant isolation, retention, deletion, audit and export controls.

## Worker private replies

The [X registry factory](../services/connector-worker/src/x-registry.ts) accepts server-owned `{ apps, secrets }` and the canonical dispatcher’s `(scope, { client, job, route })` arguments. Create one registry per attempt. Setup uses the protected subscription file to project capabilities without SQL. Only the send callback may use the transaction client. It checks the pinned ticket, inbound text DM, exact peer and account, delivery text, attempt and [current grant](channel-oauth-apps.md) on both sides of one uncached primary token lookup. Public subscriptions may coexist with `dm.received`. They confer no send authority. The authenticated `sendOnly: true` path accepts only direct text targets, has no signing key and cannot receive webhooks or answer CRC challenges.

Leave this factory disconnected until the shared handoff binds authenticated private ingress to the published revision, supports per-revision X capabilities separately from catalog defaults and supplies the approved destination without weakening the strict grant schema. A public or ambiguous source must never enter that handoff. The private route uses the pinned source record and requires null reply, comment and thread fields. It does not support bot sends, media or public transitions.

All 429 responses are terminal here. Automatic retry requires the shared dispatcher to carry a validated provider deadline through outcome persistence, set `available_at` no earlier than both that deadline and normal backoff, and enforce it on re-claim. Compute the delay from response time, including when the transaction started earlier. Keep ambiguous outcomes quarantined.

## Outbound

Construct the authorized target for each dispatch from the stored source conversation. Bind the authenticated transport to the supplied tenant, connection and X account. It must use the fixed X API origin, refuse redirects, honor the abort signal and issue one POST. Both routes require `tweet.read` and `users.read`. For XAA, public replies require a Post subscription and private sends require `dm.received`.

| Route           | Required context                                                                                                                                      | Additional grants                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `dm`            | Direct conversation, one peer, no public context                                                                                                      | [dm.read and dm.write](https://docs.x.com/x-api/direct-messages/manage/integrate) |
| `mention`       | COMMENT in the mention conversation, both comment and reply IDs equal the [summoning Post](https://docs.x.com/x-api/posts/manage-tweets/introduction) | [tweet.write](https://docs.x.com/x-api/posts/create-post)                         |
| `mention-to-dm` | Explicitly authorized private transition to the same author, direct conversation, original Post ID in `replyToExternalId` only                        | dm.read and dm.write                                                              |

A mention alone grants no permission to DM. The Post ID stays local during a transition. For one image, GIF or video, bind an unexpired [media upload](https://docs.x.com/x-api/media/upload-media) by the same account and destination category to the target. The adapter requires the current `media` scope and matching media ID. Upload, download and scanning are separate operations.

Only numeric [rate headers](https://docs.x.com/x-api/fundamentals/rate-limits) are returned in success metadata or on HTTP errors. Only 429s with zero endpoint quota and structured app or user rate-limit details qualify for retry. The dispatcher must honor `retry-after` or, for a 15-minute window only, a future `x-rate-limit-reset`. Stop on account cooldowns, monthly caps and ambiguous responses. [Credit exhaustion](https://docs.x.com/x-api/fundamentals/response-codes-and-errors) needs operator action. Reconcile unknown delivery outcomes before retrying to avoid duplicate sends.
