# Personal data

Where WasalX holds personal data, how long it is kept and how it is deleted. [AGENTS.md](../AGENTS.md) "Data safety" keeps the summary.

## What is held

- **Staff identity** — Users, memberships, invitations, operator requests, and audit actor IDs in the control database. Redis stores staff sessions for the workspace and platform portals until logout or expiry.
- **Customer contacts** — WhatsApp participant IDs and phone numbers, group participants, coexistence contacts, and WhatsApp marketing preferences in the control database. Marketing preferences stay until tenant or applicable contact deletion so later template delivery can honor stops.
- **Messages and media references** — Normalized messages, raw webhooks in the event inbox, delivery outbox payloads, media references, bot conversations, and group history in the control database.
- **Message text in Deliveries** — Owners, admins and supervisors can reveal the text of any outbound message for 60 seconds. Agents can do so only when they can open its case or its WhatsApp group in Inbox. Each reveal is audited without the text.
- **Privacy records and email routing** — Privacy requests, holds, export records, and email-routing applications in the control database.
- **WhatsApp data-deletion callback receipts** — The control database stores receipts with a hashed subject identifier. Public status expires after the number of days set by `META_DELETION_RECEIPT_RETENTION_DAYS` (required, 1 to 365 days). After status expiry, cleanup removes the subject and review-evidence digests from refused receipts and purges those receipts after the replay window. Unresolved receipts stay available for review. Held receipts keep their subject digest for as long as they remain held, even after public status expires.
- **Access requests** — Name, work email, organization, team size, language and optional message from the public request form, in the control database. They belong to no tenant. Only platform operators can read them, change their state or delete them, and each of those actions is audited without the person's details. An hourly job deletes a request 90 days after it is closed, or 365 days after it arrives.
- **Help desk and identity provider** — Help-desk tickets, articles, attachments, conversation tags and field answers, and customer and agent contact data in help-desk storage. Staff accounts and credentials in the identity provider's database.
- **Conversations started by an agent** — Starting a conversation stores a bot conversation (its chat ID is the customer's phone number), a help-desk ticket with the customer and the message, and a queued delivery, like any other conversation. One extra control-database row (`agent_conversation_starts`) keeps the conversation, connection, provider session and app IDs, the channel settings in use and the time. It holds no phone number, name or message, and it is deleted with the conversation, the provider session or the tenant. The audit entry `conversation.started` holds IDs only.
- **Conversation settings** — Tags, field definitions, saved replies and their language, working hours, reply targets and the rating question are workspace settings in help-desk storage. Some keep the ID of the staff member who last changed them. They stay until someone deletes them or the workspace is deleted.
- **Save receipts** — Each change made through the portal leaves a help-desk receipt so it is never applied twice: the operation, staff and record IDs, a digest of the request and the result. Receipts hold no message, tag or field answer. They outlive the ticket and have no expiry of their own, except availability receipts (below).
- **Agent availability** — Whether an agent is taking new conversations, and since when, in help-desk storage. Only the current state is kept, and it is removed with the help-desk account. Save receipts older than 30 days are removed when that agent next changes availability.
- **Customer ratings** — When a workspace turns the rating question on, help-desk storage keeps the customer's 1 to 5 score, the time and the ticket, team and owner IDs. The answer text is not stored, and the message ID is kept only as a digest. Ratings are part of a ticket's privacy export and are deleted with the ticket, so ticket and customer deletion remove them.
- **Unsent Inbox replies** — An operator's unsent Inbox reply or note is kept in that browser tab's session storage, one entry per workspace and staff member holding one draft per conversation, so it survives a page reload. It is never sent to the server or written to local storage. It is removed when the reply is sent, when the operator leaves the Inbox and confirms discarding it, on sign-out, when Inbox access is withdrawn, and when the tab closes. A reply whose send is unconfirmed is not kept. A browser that restores a closed tab can restore its session storage too, so signing out is the way to clear it on a shared machine.
- **Other browser records** — The tab's session storage keeps the operation ID and record IDs of a change whose result is not known yet, and an unsaved working-hours or reply-target form while the person signs in again. Neither holds customer content. Local storage keeps the theme, the language and recently used emoji.
- **Group invite links** — An eligible tenant administrator or owner can retrieve the current link in Channels, under Groups. The drawer keeps it in memory, conceals it until shown, and discards it when the drawer or authorized session changes. Choosing Copy writes the link to the system clipboard. A confirmed reset invalidates the previous link.
- **Object storage and backups** — Media and privacy exports in object storage. Backups can contain copies of database and help-desk data.
- **Outside processors** — The email provider receives invitee email addresses. WhatsApp providers receive recipients and message content.
- **Logs** — Structured application logs identify people and records by ID and redact sensitive fields by key. Free-text redaction truncates at token boundaries and scans only the retained prefix.

## Audit activity

Audit history is append-only. New audit entries in the control database store UUID target IDs in lowercase. The optional `targetId` query parameter on `/api/audit` and `/api/audit/export` filters within the signed-in tenant before the page or export limit applies. Matching a UUID ignores case, including in historical entries. Other target IDs use exact spelling. Exports retain the original spelling of historical entries.

## Retention

Tenant retention settings keep resolved cases and media for 1 to 3,650 days, with a default of 90 days. Group history uses its own setting with the same range and default. Unmatched webhook diagnostics are eligible for purge within 24 hours, subject to legal holds. Privacy exports expire within 168 hours.

## Deletion and export

What the portal added to conversations follows the ticket and the conversation:

| Record | Privacy export | Deleted with |
| --- | --- | --- |
| Tags | `wasalx_tags` in the ticket | The ticket |
| Field answers | `wasalx_fields` in the ticket | The ticket, or the field |
| Ratings | `wasalx_ratings` in the ticket | The ticket |
| Record of an agent's start | Not exported; the conversation and ticket are | The bot conversation |
| Availability | Not in ticket exports | The help-desk account |

Privacy deletion and export requests stay within the tenant and can target the tenant, a ticket, a reference, a participant, or a help-desk user. Active legal holds block applicable deletions. The WhatsApp provider's data-deletion callback also accepts requests.

In tenant settings, the Requests and Never delete lists under Privacy show the newest records first. Use the button below either list to reach older records. The list APIs return the same arrays and include an `X-Next-Cursor` header when older records exist. Send that value as the next request's `cursor` query parameter. Both endpoints accept an optional `limit`.

## Public policy text

The public [privacy policy and terms](../lib/public-content/legal.ts) repeat these facts for visitors, so change both together. That file holds the default text. A platform operator can replace it, and fill in the company details it uses, under Public pages in the operator console. Each save adds a version with an effective date and is audited without its text. A line that needs a missing company detail is left out, so visitors never see a gap. Once an operator has saved a text, a change to the default no longer reaches visitors: put the default in the editor and save it again. Company details can name a contact address, and versions are kept as the record of what was in force.
