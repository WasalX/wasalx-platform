# Web chat connector

Use `webChatProvider().parseConfiguration` for the active revision's
`allowedOrigins`, `allowAnonymous` and optional `sessionTtlSeconds`. Pass the
result as `configuration` alongside trusted bindings to `createWebChatAdapter`.
Resolve only `secret://<tenantId>/connections/<connectionId>/web-chat/visitor-hmac`
for website proofs. WasalX issues opaque sessions independently. Register with
`registry.registerCanonicalAdapter(adapter)` in that connection's registry.
Resolve tenant, connection, allowed HTTPS origins and keys server-side.
Reject an absent or ambiguous Origin header before CORS or session handling.
Exact origin checks constrain browsers. They do not authenticate visitors.

## Session exchange

The embedding page posts `{}` when anonymous access is enabled or
`{proof: {visitorId, issuedAt, expiresAt, nonce, signature}}` to open a session.
The tenant backend derives the opaque visitor ID from its authenticated user
and signs the following compact UTF-8 JSON array with HMAC-SHA256.

`JSON.stringify(["web-chat:visitor:v1", tenantId, connectionId, origin, visitorId, issuedAt, expiresAt, nonce])`

Use a random connection key of at least 32 bytes, a fresh base64url nonce
(at least 16 random bytes), integer Unix seconds, a lifetime of at most five
minutes and a lowercase hex signature. IDs use 1–128 ASCII letters, digits,
hyphens or underscores. Keep the key on the server. The storage transaction
must reject replay across replicas and commit before returning success.

Call `openSession(body, headers)` and return its token and expiry with
`Cache-Control: no-store`. Keep the token in memory. Use fetch with an
Authorization bearer header for messages, attachments and streams. Never log
the token or proof or put them in URLs. An isolated iframe needs a parent
relay with exact postMessage origin and source checks. Authorize subscriptions
via `authenticateSession(headers)`, restrict them to its conversation and stop
delivery on expiry or revocation. A new anonymous session has a new identity.

## Messages

Accept `{messageId, text?, mediaIds?}` with text or attachments. Treat text as
plain text. Map canonical conversation and message identifiers to external
IDs in storage and deduplicate by scoped external message ID. Replies use the
same conversation, the connection as sender and the visitor as sole recipient.
The publisher must check conversation ownership and enforce idempotency.
Resolve FILE attachment IDs through scoped, direction-specific upload grants.
Serve bytes only after reauthorization. Do not expose object keys or signed URLs.

## Reply publication

Bind `publish: createWebChatPublisher(scope, {client, job, route})` in the
trusted registry factory after the dispatcher has locked and verified the
pinned route. Use its tenant transaction, active revision, leased job
(`id`, `lease`, `attempts`) and resolved source (`sourceRecordId`, `sourceId`). Keep
the transaction open through attempt settlement. The callback returns the
stored provider ID, including on an exact replay. The adapter replaces the
delivery placeholder only after validating that receipt.

For text replies the worker requires the inbound message's trusted
`content.webChat.sessionId` and locks that session through commit. A missing,
revoked or expired session blocks publication even if the same visitor has
another session. The stream reads canonical outbound rows marked with
`{webChat: {sessionId, visibility: "PUBLIC"}}` in database timestamp order.
The worker never opens a new conversation, queues another delivery or sends
media through the text stream.
