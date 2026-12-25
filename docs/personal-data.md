# Personal data

Where WasalX holds personal data, how long it is kept and how it is deleted. [AGENTS.md](../AGENTS.md) "Data safety" keeps the summary.

## What is held

- **Staff identity** — Users, memberships, invitations, operator requests, and audit actor IDs in the control database, and the contact email a workspace names for its own members, removed when the workspace is closed. A workspace logo is one small picture without its original hidden details, seen by members only and removed when the workspace is closed. Redis stores staff sessions for the workspace and platform portals until logout or expiry. Keycloak stores sign-in accounts. An invitee without one gives a first name, last name and password on the invitation page; WasalX passes them to Keycloak and stores neither the password nor the names in the control database or the audit log at that step. Tenant services can read a staff record only while acting for a workspace that person belongs to. Audit history still shows the name of a person who has left.
- **Company sign-in** — The control database keeps each workspace's provider name, address and client ID, its email domains with their DNS codes, and the IDs of the staff who changed them, until an owner removes them or the workspace is deleted. Keycloak keeps the client secret, and for each person who used company sign-in the link to their ID at that provider. The audit log records changes without the secret. Looking up a company by work email stores nothing.
- **Platform operators** — The sign-in subject, email, name, roles and last visit of each person who signed in to the operators' console (`platform_operators`). An upgrade adds the subjects found in the operator audit history; their names appear once they sign in again. Taking away every role removes their access but keeps the row, so past actions stay attributable.
- **Billing details** — The organization's legal name, tax number, address and billing email in the control database (`tenant_billing_profiles`). Each invoice keeps its own copy of them as issued. Only owners change them; the audit says that they changed, not what they contain.
- **Customer contacts** — WhatsApp participant IDs and phone numbers, group participants, coexistence contacts, and WhatsApp marketing preferences in the control database. Marketing preferences stay until tenant or applicable contact deletion so later template delivery can honor stops.
- **Messages and media references** — Normalized messages, raw webhooks in the event inbox, delivery outbox payloads, media references, bot conversations, and group history in the control database.
- **Message text in Deliveries** — Owners, admins and supervisors can reveal the text of any outbound message for 60 seconds. Agents can do so only when they can open its case or its WhatsApp group in Inbox. Each reveal is audited without the text.
- **Privacy records and email routing** — Privacy requests, holds, export records, and email-routing applications in the control database.
- **Staff alerts** — Alerts, alert choices and the state of alert emails for each member in the control database. An alert holds its kind, a count and at most the name of a number or record, never message text or customer details. The mailer reads a member's address when it sends and stores no copy.
- **WhatsApp data-deletion callback receipts** — The control database stores receipts with a hashed subject identifier. Public status expires after the number of days set by `META_DELETION_RECEIPT_RETENTION_DAYS` (required, 1 to 365 days). After status expiry, cleanup removes the subject and review-evidence digests from refused receipts and purges those receipts after the replay window. Unresolved receipts stay available for review. Held receipts keep their subject digest for as long as they remain held, even after public status expires.
- **Access requests** — Name, work email, organization, team size, language and optional message from the public request form, in the control database. They belong to no tenant. Only platform operators can read them, change their state or delete them, and each of those actions is audited without the person's details. An hourly job deletes a request 90 days after it is closed, or 365 days after it arrives.
- **Help desk and identity provider** — Help-desk tickets, articles, attachments, conversation tags and field answers, and customer and agent contact data in help-desk storage. Staff accounts and credentials in the identity provider's database.
- **Conversations started by an agent** — Starting a conversation stores a bot conversation (its chat ID is the customer's phone number), a help-desk ticket with the customer and the message, and a queued delivery, like any other conversation. One extra control-database row (`agent_conversation_starts`) keeps the conversation, connection, provider session and app IDs, the channel settings in use and the time. It holds no phone number, name or message, and it is deleted with the conversation, the provider session or the tenant. The audit entry `conversation.started` holds IDs only.
- **Conversation settings** — Tags, field definitions, saved replies and their language, working hours, reply targets and the rating question are workspace settings in help-desk storage. Some keep the ID of the staff member who last changed them. They stay until someone deletes them or the workspace is deleted.
- **Written message templates** — Template text, samples and the status Meta gave, in the control database. The editor asks staff not to use real customer data in samples. A template Meta never received can be deleted in the portal; the others stay until tenant deletion. The text and samples go to Meta only when staff send a template for approval. Audit entries hold no template text.
- **Save receipts** — Each change made through the portal leaves a help-desk receipt so it is never applied twice: the operation, staff and record IDs, a digest of the request and the result. Receipts hold no message, tag or field answer. They outlive the ticket and have no expiry of their own, except availability receipts (below).
- **Agent availability** — Whether an agent is taking new conversations, and since when, in help-desk storage. Only the current state is kept, and it is removed with the help-desk account. Save receipts older than 30 days are removed when that agent next changes availability.
- **Customer ratings** — When a workspace turns the rating question on, help-desk storage keeps the customer's 1 to 5 score, the time and the ticket, team and owner IDs. The answer text is not stored, and the message ID is kept only as a digest. Ratings are part of a ticket's privacy export and are deleted with the ticket, so ticket and customer deletion remove them.
- **Unsent Inbox replies** — An operator's unsent Inbox reply or note is kept in that browser tab's session storage, one entry per workspace and staff member holding one draft per conversation, so it survives a page reload. It is never sent to the server or written to local storage. It is removed when the reply is sent, when the operator leaves the Inbox and confirms discarding it, on sign-out, when Inbox access is withdrawn, and when the tab closes. A reply whose send is unconfirmed is not kept. A browser that restores a closed tab can restore its session storage too, so signing out is the way to clear it on a shared machine.
- **Unsaved automation drafts** — An unsaved bot flow or ticket event rule is kept in the browser's local storage, one entry per workspace, staff member and flow, so its author finds it again after a reload or a new sign-in. The portal never offers it to anyone else who signs in on the same browser. It is removed when the author saves, cancels or discards it, not on sign-out, so its text stays on that device until then and could be read there with browser tools. Drafts saved before they had an owner are deleted when the portal opens.
- **Other browser records** — The tab's session storage keeps the operation ID and record IDs of a change whose result is not known yet, and an unsaved working-hours or reply-target form while the person signs in again. Neither holds customer content. Local storage also keeps the theme, the language and recently used emoji.
- **Group invite links** — An eligible tenant administrator or owner can retrieve the current link in Channels, under Groups. The drawer keeps it in memory, conceals it until shown, and discards it when the drawer or authorized session changes. Choosing Copy writes the link to the system clipboard. A confirmed reset invalidates the previous link.
- **Object storage and backups** — Media and privacy exports in object storage. Backups can contain copies of database and help-desk data.
- **API keys** — The control database keeps each key's name, permissions, SHA-256 digest, first and last characters, the ID of the staff member who created it, and when it was created, last used, expires and was revoked. The key itself is never stored. Revoked keys stay in the list until the workspace is deleted.
- **Webhooks** — The control database keeps each address, its description and an event log. Log entries hold record IDs, ticket numbers and states, never message text or phone numbers, and are removed after 30 days or with the webhook. Signing secrets are in the secret store. The workspace chooses who receives the events. See [Customer API and webhooks](customer-api.md).
- **Outside processors** — The email provider receives invitee email addresses, and the address, workspace name and alert text for each alert email. WhatsApp providers receive recipients and message content.
- **Logs** — Structured application logs identify people and records by ID and redact sensitive fields by key. Free-text redaction truncates at token boundaries and scans only the retained prefix.

## Audit activity

Audit history is append-only. New audit entries in the control database store UUID target IDs in lowercase. The optional `targetId` query parameter on `/api/audit` and `/api/audit/export` filters within the signed-in tenant before the page or export limit applies. Matching a UUID ignores case, including in historical entries. Other target IDs use exact spelling. Exports retain the original spelling of historical entries.

The audit page and its export can also be limited by area, person or kind of actor, and date. The control API applies every filter inside the signed-in tenant. Areas come from the first part of the action name, listed once in [audit-areas.ts](../packages/core/src/audit-areas.ts). An export records the area, actor and dates it was limited to.

Platform operators have their own log in the platform console. It lists what operators did, including the actions that are recorded only in the affected workspace's log, and never lists activity by workspace members. Opening or exporting it adds an entry to the same log. Record workspace changes with `appendAudit` in the same transaction as the change, and operator changes in `platform_operations_audit_events`. Never put secrets, message text, phone numbers or customer names in either.

## Retention

Tenant retention settings keep resolved cases and media for 1 to 3,650 days, with a default of 90 days. Group history uses its own setting with the same range and default. Unmatched webhook diagnostics are eligible for purge within 24 hours, subject to legal holds. Privacy exports expire within 168 hours. The export made for closing a workspace stays available for the whole grace period, 7 to 90 days; cancelling the closing returns it to the workspace's own limit. Staff alerts are deleted 90 days after they were last raised, and with their alert choices when the member is removed.

## Closing a workspace

A platform owner closes a workspace from the console. The steps run on their own:

1. **Export.** A tenant-wide privacy export is made. Only the workspace can download it, under Settings, Privacy. An export over the size limits stops the closing, and nothing is deleted.
2. **Grace period.** It starts when the export is ready. Staff keep working, and the closing can be cancelled. Messages that arrive in this time are deleted later but are not in that export; the workspace can make another one.
3. **Deletion.** The tenant-wide privacy deletion runs, and no new messages are admitted. An active legal hold stops the closing before this step.
4. **Turned off.** The workspace is suspended and cannot be reactivated.

Each step is written to the workspace's audit history and the platform's. What stays: the audit history, issued invoices, credit notes and payments (see below), the closing record, staff accounts, and the help desk's stopped server with anything the privacy deletion does not cover, such as tickets that came only by email. Removing that server's storage is still a manual step.

Issued invoices, credit notes and payments are kept as tax records after a workspace is closed, for the number of years set in the console (10 by default, at least 6), and then deleted. The billing details and billing email are deleted soon after closing; a document keeps the legal name, tax and registration numbers and address it was issued with. A privacy deletion does not remove these records. See [Billing](billing.md).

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
