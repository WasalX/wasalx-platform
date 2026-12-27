# Customer API and webhooks

A workspace's own systems can read its data with an API key and receive events through webhooks. Owners and admins manage both in Settings, under **API and webhooks**. Auditors can look, but see only the origin of a webhook address.

The list of requests, fields, permissions, events and retry times is [packages/core/src/developer-api.ts](../packages/core/src/developer-api.ts). The service, the reference page in Settings and the OpenAPI file at `/api/v1/openapi.json` all read it.

## API keys

- A key reads one workspace and cannot change anything. The workspace comes from the key, never from the request.
- The key is shown once. The database stores its SHA-256 digest, and the application role cannot read the digest back.
- A person can only give a key permissions they have. Creating a key needs a recent privileged sign-in; revoking does not, so a leaked key can be stopped at once.
- A key stops working when it is revoked, when it expires, or while the workspace is not active. It keeps working after the person who made it leaves.
- The portal serves `/api/v1/*` and passes on only the `Authorization` header, so the control API needs no public address.
- Each key has its own [request limit](development.md#request-limits). Past it, requests get `429` with `Retry-After`.

## Webhooks

- Database triggers queue an event in the same transaction as the change, so an event is neither lost nor sent for a change that was rolled back. Payloads hold IDs, ticket numbers and states, never message text or phone numbers.
- Requests follow [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Signing secrets are kept in the secret store. A replaced secret keeps signing beside the new one for 24 hours.
- An event can arrive more than once or out of order. A failed event is tried 8 times over about two days, then marked failed. Anyone who manages webhooks can send it again while it is in the log.
- After 3 failed tries in a row, owners and admins get a [staff alert](notifications.md). It closes when a try succeeds, or when the webhook is turned off, deleted or given a new address.
- An address must be `https` on port 443. Before each request the worker resolves the name, refuses it if any answer is a private, loopback, link-local or shared address, connects to the address it checked, and does not follow redirects.

## Operations

- The connector worker needs outbound TCP 443 to the public internet. In Helm, `workerAllowedEgressCidrs` must allow it, or events fail with "couldn't connect".
- `WEBHOOK_WORKER_CONCURRENCY` sets how many workspaces one worker sends for at a time.

## Add a request or an event

1. Add it to `API_OPERATIONS` or `WEBHOOK_EVENT_TYPES`, with its fields. Published fields are a contract: add to them, never rename or remove one.
2. Add the query to `services/control-api/src/public-api.controller.ts`, or the trigger in a new migration.
3. Add its name in `lib/i18n/messages/en/developer.ts` and `ar/developer.ts`.
