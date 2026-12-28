# Staff alerts

How WasalX tells staff that something needs them, in the portal and by email.

## Raise an alert

Raise an alert in the transaction that changes the data. In the control API, call `raiseNotification` from [notifications.ts](../services/control-api/src/notifications.ts). In a trigger or SQL function with a tenant context, use `app.raise_notification(kind, key, params)`. Both insert one queued row, so they take no lock on other alerts and roll back with the change.

- Use a stable `key` for each problem, such as a record ID. While the alert is open, raising the same key again adds to its count and marks it unread.
- For an alert that only some people may get, call `raiseNotificationOnce` with their user IDs. It raises a key once, even after the alert was read or ended, so put the moment in the key.
- Call `resolveNotification` or `app.resolve_notification` when the problem is over.
- Pass a day as `date`, in the form `2027-01-08`. It is written out in each language.
- Keep message text, customer names, phone numbers and email addresses out of the key and the params.

## Add a kind

Add one entry to [packages/core/src/notifications.ts](../packages/core/src/notifications.ts) with the permission that receives it, who gets email by default, the screen (and its section, if any) it opens, and the English and Arabic text. No migration is needed. The portal and the emails use the same entry.

## Delivery

The control API turns queued rows into one alert for each active member with the right permission, or only the named members among them, using that person's choices. Emails wait two minutes and are dropped if the problem ends or the person reads the alert first. One problem sends a person at most one email an hour.

If a workspace's alerts cannot be processed, that workspace waits 10 seconds before the next try, then twice as long each time, up to 5 minutes. Other workspaces are not held up, no queued alert is lost, and the first success ends the wait. `notification_dispatch_retries` holds the number of failures and the next time for each failing workspace. It holds no personal data, and the row is deleted on success or with the workspace.

The invitation mailer sends the emails with its own provider and sender settings. An SMTP provider needs nothing else. An HTTPS provider also needs `NOTIFICATION_EMAIL_TEMPLATE_ID`, the ID of a template that prints the `subject`, `text`, `html` and `action_url` values. Without it, alerts stay in the portal only.
