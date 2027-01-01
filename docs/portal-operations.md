# Portal operations

The signed-in portal reads and changes conversations through `POST /api/inbox` with `{"operation": "...", "input": {...}}`. The control API checks the workspace role, then the add-on checks the person's own help-desk access. The [controller](../services/control-api/src/portal-workspace.controller.ts) lists every operation and its gate. This page covers the operations added with the redesign. They need add-on 0.5.101 or later.

## Rules for every operation

- Unknown operations and unknown input keys are refused. IDs are strings.
- A write carries an `operation_id` (UUID). Sending the same one again returns the first result and changes nothing.
- A changed record carries `version`; a save sends it as `expected_version` and gets HTTP 409 when someone else saved first.
- A list returns `items` and `next_cursor`. `limit` is 1 to 100.
- When a write gives no clear answer, ask its receipt operation. Do not send the write again with a new `operation_id`.

## Operations

| Area | Read | Change | Who may change |
| --- | --- | --- | --- |
| Inbox list | `CONVERSATION_LIST`, `WAITING_SUMMARY` | | |
| Search (add-on 0.5.106) | `SEARCH` | | |
| Tags and fields on a case | `CONVERSATION_FIELDS_SHOW` | `CONVERSATION_TAGS_SAVE`, `CONVERSATION_FIELDS_SAVE` | `ticket:write` |
| Start a WhatsApp conversation | `CONVERSATION_START_OPTIONS`, `CONVERSATION_START_RECEIPT` | `CONVERSATION_START` | `ticket:write` |
| Approved message in a case | `TICKET_TEMPLATE_LIST`, `TICKET_TEMPLATE_RECEIPT` | `TICKET_TEMPLATE_SEND` | `ticket:write` |
| Own availability | `AVAILABILITY_SHOW` | `AVAILABILITY_SAVE` | `ticket:write` |
| Tags, fields, saved replies | `TAG_LIST`, `FIELD_LIST`, `SAVED_REPLY_LIST` | `_CREATE`, `_SAVE` and `_DELETE` for `TAG`, `FIELD` and `SAVED_REPLY` | `settings:write` |
| Working hours and reply targets | `HOURS_LIST`, `TARGET_LIST` | `_CREATE`, `_SAVE` and `_DELETE` for `HOURS` and `TARGET` | `settings:write` |
| Alerts about reply targets (add-on 0.5.105) | `TARGET_ALERTS_SHOW` | `TARGET_ALERTS_SAVE` | `settings:write` |
| Customer rating | `RATING_SHOW` | `RATING_SAVE` | `settings:write` |
| Reports | `REPORT_SUMMARY` | | |

- Changes that need `settings:write` also need a recent strong sign-in. `SETUP_RECEIPT` returns the result of any of them; with `cancel_if_missing` it stops a change that never arrived.
- `HOURS_LIST`, `TARGET_LIST`, `TARGET_ALERTS_SHOW` and `RATING_SHOW` need `settings:read`. `REPORT_SUMMARY` is for owners, administrators and supervisors and covers at most 92 days.
- "Within target" in `REPORT_SUMMARY` is the share of first replies sent in the period that met their reply target. Zammad measures it in working hours, from the start of the conversation, and records it with the ticket, so the target that applied then counts. A conversation without a target is left out, and so is one that still waits for a first reply. A WhatsApp chat keeps one ticket through many cases, and Zammad measures only the first of them: replies in its later cases are not counted. The figure is absent when no first reply had a target.
- "What people ask about" lists the five most used tags of the conversations with a customer message in the period, as they are tagged now. The tags of a WhatsApp chat stay with it through its cases. Both figures follow the team filter and the teams that the person may read, and need an add-on that returns them.
- Every minute the add-on compares waiting conversations with their native escalation time and sends the ones to alert about to `POST /internal/v1/zammad/target-alerts`, with the people who can read them. A conversation is waiting when the customer wrote last and no bot has it. The owner gets one alert before the time and the chosen team gets one after it. The [staff alert](notifications.md) ends when someone answers.
- For owners, administrators and supervisors `WAITING_SUMMARY` also returns `people`: up to 20 active people who can own a conversation in the teams that the reader may read, with their open conversations in those teams and whether they are available, and `people_total`, the number of all such people. An older add-on returns neither, and a supervisor's Home then shows the teams.
- An agent's Home shows three figures: the conversations of their teams that wait for an answer and those that their teams answered today, both from `WAITING_SUMMARY`, and their own open conversations, from `CONVERSATION_LIST` with `view: "mine"`.
- `SEARCH` finds conversations, cases and files that the person may read, private and group chats together. It needs at least two letters and returns the newest match of each conversation; `type`, `team_id`, `tag` and `days` narrow it.
- The counts in `CONVERSATION_LIST` stop at 1,000.
- Add-on 0.5.113 accepts an optional uppercase `channel` on `CONVERSATION_LIST`. It intersects with `kind` before pagination and counting. Keep the filters unchanged across pages. An explicit channel can appear on a case with `kind: "other"`.
- When an older add-on rejects the channel key, Inbox starts the shared list without that key and filters loaded pages locally. The “Other channel” option also works locally because it includes unknown and missing channels. These local filters hide unfiltered totals and keep the next page available.
- `CONVERSATION_LIST` with `view: "waiting"` starts with the conversation that has waited longest, over cases and group chats. The wait of a case starts at the first customer message after the last staff or bot message, the wait of a group chat at the first message the person has not read. Every other view starts with the newest message. This order needs both a current add-on and a current control API; until both are updated the waiting view keeps the newest message first.
- `GROUP_NOTE` adds an internal note to a group chat. The control API asks the add-on only whether the person may reply in the group, then keeps the note itself, so it never reaches the send queue. The same `request_token` always gives the same note. `GROUP_MESSAGES` and `GROUP_CONTEXT` answer with the `notes` that belong between their messages, at most the newest 200 between two messages. Until the control API is updated, the composer has no Note choice.
- `next_cursor` keeps the order of its first page. A cursor of the waiting order is refused in another view.
- `CONVERSATION_START` works only from an official number, with an approved template. The [release guide](release.md) describes its limits.

### Customer rating delivery

For a closed private WhatsApp case, the help desk can include `rating: {version: 1, closed_at}` on `POST /internal/v1/zammad/reply-preview`. Use the original UTC close instant with up to six fractional digits. Only an open window returns a usable `rating.expires_at`. An error or an absent or null expiry must suppress question creation. Echo the exact `{version: 1, closed_at, expires_at}` as `rating` on `outbound/native-intent` when required and on `outbound`, including delayed communication of a committed article. A late committed intent receives a terminal delivery receipt so ticket closure can finish.

If a reopen, state change or customer change invalidates a committed, reserved survey before communication, send top-level `rating_invalidated: true` on `outbound` with the original rating proof, native intent ID, article, actor, destination and idempotency key. This settles the reservation with a non-retryable `FAILED_TERMINAL` receipt even when the window is open. Omit the flag otherwise. A matching request that already won admission keeps its existing receipt. Invalidation cannot recall an accepted send.

The deadline is the linked customer message's provider time plus at most 24 hours. A shorter connection limit wins. A new customer message, a newer ticket transition or missing evidence invalidates the original window. Retries never extend it. Ordinary replies omit both `rating` and `rating_invalidated`.

#### Upgrading to add-on 0.5.121

1. Upgrade the control API and delivery workers first. An older API can ignore `rating_invalidated` and send a cancelled question.
2. Pause new rating questions and native agent replies. Drain queued replies and confirm that committed survey articles and native reply reservations have settled. Repeat this step before rollback. Older workers cannot enforce the deadline.
3. Install the package, run its migrations and verify it before restarting all help-desk workers together. The verifier requires a nullable JSONB `delivery_window` with no default. Resume questions and replies only after all workers support the contract.

An older pending close can request a preview using its original close time. A committed survey without delivery proof fails closed and must never be retried as an ordinary reply. Customers can still answer already delivered questions under the existing 24-hour answer rule.

Rating retries use the sanitized sender name saved on the article, even after an agent rename. Each attempt uses current permissions. An older attempted survey with conflicting sender evidence stops before posting.

### Native agent replies

Preflight must return `available: true` and a boolean `keep_open`. Queued replies need a saved ticket, connection and chat binding. Older replies without that proof fail terminally. Check the recipient and delivery history before composing a new reply. A WhatsApp survey can instead prove its original destination from its rating record.

For channels other than WhatsApp and email, direct replies require explicit `direct_text_reply: true` and `keep_open: false` at preflight. The control API must verify the source message and native group at preflight and delivery. Until it supports that contract, these replies stay unavailable. Only plain text without attachments or quotes is eligible.

### Mailbox compatibility

The bundled Google Workspace and Microsoft 365 XOAUTH2 drivers are server-only. This upgrade leaves password mailboxes and their verification jobs unchanged. It does not register the new drivers, connect a token broker or enable OAuth enrollment. Keep existing channels on their configured adapters.
