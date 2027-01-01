# Native email connector

Register `createEmailAdapter(binding, verifiedClaims, readArticle)` per authenticated
article. The catalog key is `email` on `EMAIL`. Password and OAuth credentials
stay in Zammad. The connector has no transport, token store or public webhook.

## Inbound

1. Authenticate the service scope and bind the request body with
   `ServiceAuthService.verify`. Resolve the active tenant, working instance,
   working messaging connection, open email handoff, active team mailbox
   and trusted requester (`requesterId`, `requesterEmail`) server-side.
   Resolve the active `revisionId` and exact decimal `connectionVersion`
   alongside the connection. Use the external conversation ID within that
   connection. `mailboxId` is the native `Email::Account` channel ID stored as
   `provider_connection_id`. The channel and ticket must share the handoff's
   `zammad_group_id` as `teamId`. Keep ingestion disabled until provisioned.
2. Supply an authenticated, read-only `readArticle` that checks the current
   binding and returns `EmailArticleEvidence` or null. The exported
   `EmailArticleEvidenceSchema` defines the bridge projection. Read the current
   ticket's `customer_id` and `customer_email` independently of the article.
   The inbound sender or outbound recipient must match that requester.
   Project the complete plain text, exact public
   email type, native sender role and single parsed addresses. Reject ambiguous
   recipients. Never pass through raw headers, a truncated Inbox preview,
   hidden attachments, credentials or the request body.
3. Call `admitEmailArticle(db, verifiedClaims, binding, readArticle, admitZammadMessage)`.
   The registry receives only the ticket and article references. The control
   API receives the verified claims, a snapshot of `ticketId`, `connectionId`,
   `revisionId`, `connectionVersion`, `mailboxId` and `teamId`, and the canonical
   message. Require the matching handoff, connection, revision, version,
   mailbox and team under lock in the tenant transaction before persistence
   or replay. A ticket-only admission callback is incompatible. Start
   downstream work only for `inserted: true`.

Attachment references carry the scoped article ID and native attachment ID.
They grant no download access. Reauthorize against the same native article
and tenant before serving bytes. Keep all message content out of logs.

## Outbound

Zammad sends the reply. Use `emailArticleId(binding)` for both canonical IDs.
`sendCanonicalMessage` reconciles only an exact match to an already sent
public agent email. Require native delivery state `SENT` with `notice: false`.
An applied reply operation alone cannot confirm delivery. On failure, check
native delivery state again without resubmitting the reply.
