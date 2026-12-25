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
- Every minute the add-on compares waiting conversations with their native escalation time and sends the ones to alert about to `POST /internal/v1/zammad/target-alerts`, with the people who can read them. A conversation is waiting when the customer wrote last and no bot has it. The owner gets one alert before the time and the chosen team gets one after it. The [staff alert](notifications.md) ends when someone answers.
- The counts in `CONVERSATION_LIST` stop at 1,000.
- `CONVERSATION_START` works only from an official number, with an approved template. The [release guide](release.md) describes its limits.
