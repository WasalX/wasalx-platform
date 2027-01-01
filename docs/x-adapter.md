# X canonical messaging adapter

Register an [XAdapter](../packages/connectors/src/x/index.ts) with `MessagingAdapterRegistry.registerCanonicalAdapter` in a registry scoped to one tenant and connection. The registry keys by provider. A global instance shared across accounts would misroute messages. The adapter makes no network calls by itself.

## Access and availability

[X Account Activity](https://docs.x.com/x-api/account-activity/introduction) is being deprecated. X lists approved Pay Per Use or Enterprise access, with three subscriptions and one webhook on Pay Per Use. Check the current entitlement and [metering](https://docs.x.com/x-api/getting-started/pricing) before enabling any traffic. [X Activity](https://docs.x.com/x-api/activity/introduction) has different event contracts. Its subscriptions and encrypted X Chat are outside this adapter.

- Use `access.mode: "simulation"` only with isolated fixtures. Inbound messages carry `metadata.simulation`. Simulation never invokes the send transport.
- Approved mode requires trusted, current `meteredApproved`, `subscriptionVerified` and granted user scopes. Recreate the binding on grant changes or revocation. Never read approval flags, signing keys or reply targets from client input.
- The [Account Activity quickstart](https://docs.x.com/x-api/account-activity/quickstart) requires Read, Write and Direct Messages permission and three-legged OAuth 1.0a for subscriptions. The [subscription reference](https://docs.x.com/x-api/account-activity/create-subscription) also lists OAuth 2.0 user tokens. Verify an actual subscription separately before marking it active. Webhook management needs an app-only token.
- Use [OAuth 2.0 Authorization Code with PKCE](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code), S256 and state. Request `offline.access` only for refresh. Resolve BYO app secrets from tenant-bound `secret://` references server-side. OAuth lifecycle, webhook registration, revocation handling and storage belong to the host.

## Inbound

Follow the [webhook guide](https://docs.x.com/x-api/webhooks/quickstart). On HTTPS GET pass the original query parameters and headers to `xCrcResponse`. Return its JSON with HTTP 200 or reject a null result. Configure the OAuth 2.0 client secret and signature header, or explicitly select the legacy OAuth 1.0 consumer secret and header. The signed nonce and 48-character token check protect against signing arbitrary data.

On POST pass the raw bytes (up to 2,000,000) and headers to the canonical methods. Normalization independently authenticates every delivery. Route non-message events such as revocations and deletion notices to their own handlers. Persist replay protection by tenant, connection and message ID before triggering side effects. X may redeliver a signed event. Raw external IDs alone do not distinguish DMs and Posts.

Only explicit [mentions](https://docs.x.com/x-api/users/get-mentions) from unprotected authors become public comments. The adapter removes profile objects and media URLs. Treat message content and IDs as personal data under the host's tenant isolation, retention, deletion, audit and export controls.

## Outbound

Construct the authorized target for each dispatch from the stored source conversation. Bind the authenticated transport to the supplied tenant, connection and X account. It must use the fixed X API origin, refuse redirects, honor the abort signal and issue one POST. Both routes require `tweet.read` and `users.read`.

| Route           | Required context                                                                                                                                      | Additional grants                                                                 |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `dm`            | Direct conversation, one peer, no public context                                                                                                      | [dm.read and dm.write](https://docs.x.com/x-api/direct-messages/manage/integrate) |
| `mention`       | COMMENT in the mention conversation, both comment and reply IDs equal the [summoning Post](https://docs.x.com/x-api/posts/manage-tweets/introduction) | [tweet.write](https://docs.x.com/x-api/posts/create-post)                         |
| `mention-to-dm` | Explicitly authorized private transition to the same author, direct conversation, original Post ID in `replyToExternalId` only                        | dm.read and dm.write                                                              |

A mention alone grants no permission to DM. The Post ID stays local during a transition. For one image, GIF or video, bind an unexpired [media upload](https://docs.x.com/x-api/media/upload-media) by the same account and destination category to the target. The adapter requires the current `media` scope and matching media ID. Upload, download and scanning are separate operations.

Only numeric [rate headers](https://docs.x.com/x-api/fundamentals/rate-limits) are returned in success metadata or on HTTP errors. The dispatcher must honor the retry window on eligible 429s. [Credit exhaustion](https://docs.x.com/x-api/fundamentals/response-codes-and-errors) needs operator action. Reconcile unknown delivery outcomes before retrying to avoid duplicate sends.
