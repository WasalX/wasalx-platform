# X canonical messaging adapter

Use [validateXConfig(input)](../packages/connectors/src/x/index.ts) on the resolved server binding. Keep its result private. Store only the grant-aware snapshot from `xChannelCapabilities(input)` as capabilities. Register `createXAdapter(input, transport)` with `MessagingAdapterRegistry.registerCanonicalAdapter` in a registry scoped to one tenant and connection. The registry keys by provider. A global instance shared across accounts would misroute messages. The adapter makes no network calls by itself.

## Access and availability

[X Activity (XAA)](https://docs.x.com/x-api/activity/introduction.md) requires user consent for all three supported subscriptions, including notifications about public Posts. Check app entitlement, [metering](https://docs.x.com/x-api/getting-started/pricing), account authorization and each active subscription independently. Each delivered Post event can incur a charge. [Synthetic registry tests](../tests/x-activity.test.mjs) establish no live access, billing approval or webhook registration.

- Use `access.mode: "simulation"` only with isolated fixtures. Inbound messages carry `metadata.simulation`. Simulation never invokes the send transport.
- Approved mode requires trusted, current `meteredApproved`, `subscriptionVerified`, `tweet.read` and `users.read`. For XAA, set `access.subscribedEventTypes` to a nonempty list of distinct verified event types for this app, account and webhook. The same list selects XAA fixtures in simulation. Never read grants, signing keys or reply targets from client input. Disable the binding on expiry or revocation until reverified.
- Omitting the list selects deprecated [Account Activity (AAA)](https://docs.x.com/x-api/account-activity/introduction) only. Preserve this setting only on verified legacy connections. Neither mode accepts the other's envelope. Never fall back to AAA when an XAA grant fails.
- The [Account Activity quickstart](https://docs.x.com/x-api/account-activity/quickstart) requires Read, Write and Direct Messages permission and three-legged OAuth 1.0a for subscriptions. The [subscription reference](https://docs.x.com/x-api/account-activity/create-subscription) also lists OAuth 2.0 user tokens. Verify an actual subscription separately before marking it active. Webhook management needs an app-only token.
- Use [OAuth 2.0 Authorization Code with PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), S256 and state. Request `offline.access` only for refresh. Resolve BYO app secrets from tenant-bound `secret://` references server-side. OAuth lifecycle, webhook registration, revocation handling and storage belong to the host.

## Inbound

Follow the [webhook guide](https://docs.x.com/x-api/webhooks/quickstart). On HTTPS GET pass the original `URLSearchParams`, `Headers` and signing binding to `xCrcResponse`. Return its JSON with HTTP 200 or reject a null result. Supply `signing.kind` and resolved `signing.secret`. For `oauth2` use the app client secret and `X-Twitter-Webhooks-Signature-OAuth2`. For legacy `oauth1` use the consumer secret and `X-Twitter-Webhooks-Signature`. Keep the delegated user access token inside the injected transport. The signed nonce and 48-character token check protect against signing arbitrary data.

On POST pass an unmodified `Uint8Array` or Node `Buffer` (up to 2,000,000 bytes) and `Headers` to the canonical methods. Normalization independently authenticates every delivery. Route non-message events such as revocations and deletion notices to their own handlers. Persist replay protection by tenant, connection and message ID before triggering side effects. X may redeliver a signed event. Raw external IDs alone do not distinguish DMs and Posts.

For [XAA deliveries](https://docs.x.com/x-api/activity/event-payloads.md), the signed `data.filter.user_id` must equal the bound account. Subscription tags and delivery IDs grant no access. Use the same canonical message ID across retries, legacy cutover and overlapping mention and reply notifications.

| Subscribed event      | Required evidence                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dm.received`         | `dm.read` in approved mode and unencrypted message-create events addressed to the account. Encrypted X Chat is unsupported.                       |
| `post.mention.create` | Account ID in mention entities, including long-form Post entities. Legacy AAA requires an explicit mention too.                                   |
| `post.reply.create`   | Direct parent Post ID and parent author. A deeper reply to another author must also mention the account. The optional expanded parent must agree. |

Verified public Posts become `COMMENT` messages in the existing mention conversation. The incoming Post ID is `commentId`. The immediate parent is `replyToExternalId`, even when the thread root differs. Require one matching author expansion with `protected: false`. Reposts, unsupported references, restricted visibility and ambiguous [media expansions](https://docs.x.com/x-api/fundamentals/expansions.md) fail closed. Only referenced media keys and types survive. An inbound key cannot authorize an [outbound upload](x-media.md). Treat message content and IDs as personal data under the host's tenant isolation, retention, deletion, audit and export controls.

## Outbound

Construct the authorized target for each dispatch from the stored source conversation. Bind the authenticated transport to the supplied tenant, connection and X account. It must use the fixed X API origin, refuse redirects, honor the abort signal and issue one POST. Both routes require `tweet.read` and `users.read`. For XAA, public replies require a Post subscription and private sends require `dm.received`.

| Route           | Required context                                                                                                                                      | Additional grants                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `dm`            | Direct conversation, one peer, no public context                                                                                                      | [dm.read and dm.write](https://docs.x.com/x-api/direct-messages/manage/integrate) |
| `mention`       | COMMENT in the mention conversation, both comment and reply IDs equal the [summoning Post](https://docs.x.com/x-api/posts/manage-tweets/introduction) | [tweet.write](https://docs.x.com/x-api/posts/create-post)                         |
| `mention-to-dm` | Explicitly authorized private transition to the same author, direct conversation, original Post ID in `replyToExternalId` only                        | dm.read and dm.write                                                              |

A mention alone grants no permission to DM. The Post ID stays local during a transition. For one image, GIF or video, bind an unexpired [media upload](https://docs.x.com/x-api/media/upload-media) by the same account and destination category to the target. The adapter requires the current `media` scope and matching media ID. Upload, download and scanning are separate operations.

Only numeric [rate headers](https://docs.x.com/x-api/fundamentals/rate-limits) are returned in success metadata or on HTTP errors. Only 429s with zero endpoint quota and structured app or user rate-limit details qualify for retry. The dispatcher must honor `retry-after` or, for a 15-minute window only, a future `x-rate-limit-reset`. Stop on account cooldowns, monthly caps and ambiguous responses. [Credit exhaustion](https://docs.x.com/x-api/fundamentals/response-codes-and-errors) needs operator action. Reconcile unknown delivery outcomes before retrying to avoid duplicate sends.
