# Customer API and webhooks

A workspace's own systems can read its data and make a small set of safe mutations with an API key, then receive events through webhooks. Owners and admins manage both in Settings, under **API and webhooks**. Auditors can look, but see only the origin of a webhook address.

The list of requests, fields, permissions, events and retry times is [packages/core/src/developer-api.ts](../packages/core/src/developer-api.ts). The service, the reference page in Settings and the OpenAPI file at `/api/v1/openapi.json` all read it.

## API keys

- A key is bound to one workspace and can only perform the published operations for its scopes. The workspace comes from the key, never from the request.
- The key is shown once. The database stores its SHA-256 digest, and the application role cannot read the digest back.
- A person can only give a key permissions they have. Creating a key needs a recent privileged sign-in; revoking does not, so a leaked key can be stopped at once.
- A key stops working when it is revoked, when it expires, or while the workspace is not active. It keeps working after the person who made it leaves.
- The portal serves `/api/v1/*` and forwards only the API authorization, version and idempotency headers plus the JSON body, so the control API needs no public address.
- Each key has its own [request limit](development.md#request-limits). Past it, requests get `429` with `Retry-After`.
- `/api/v1` is OpenAPI `3.1.0` and returns `X-API-Version: 1` on successful API responses. `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) are reserved response headers and appear only when a route has a retirement policy.
- Write requests require a scope matching the staff permission and an `Idempotency-Key` header. Reusing a key with the same request replays the original result. Reusing it with different content returns `409`.

## Write requests

The first customer-API mutation is deliberately narrow. `POST /api/v1/groups/{group_id}/notes` adds a private staff note to a tenant-owned WhatsApp group. The note is stored in the RLS-protected `group_notes` table and never reaches WhatsApp. The request body is `{ "text": "..." }`, and the key needs `group:write`.

Every new note is written to the append-only audit log with the API-key actor and request ID. A missing group, invalid body, cross-tenant identifier, or reused idempotency key with different content is rejected.

## Webhooks

- Database triggers queue an event in the same transaction as the change, so an event is neither lost nor sent for a change that was rolled back. Payloads hold IDs, ticket numbers and states, never message text or phone numbers.
- Requests follow [Standard Webhooks](https://www.standardwebhooks.com/) (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Signing secrets are kept in the secret store. A replaced secret keeps signing beside the new one for 24 hours.
- An event can arrive more than once or out of order. After 8 unsuccessful attempts an event becomes a dead letter. Managers can resend it individually or replay up to 100 dead letters at once (25 by default) during the 30-day log window. Replay preserves the event ID and requires an active webhook whose circuit is not open.
- After 10 consecutive failures (configurable from 3 to 100), the circuit opens and holds queued events. After the cooldown (default 300 seconds, range 30–86,400), one due event tests recovery. Success resumes delivery, failure restarts the cooldown. Managers can reset the circuit early. Counters track successful and failed attempts since telemetry began, while the dead letter count reflects the current log.
- After 3 failed tries in a row, owners and admins get a [staff alert](notifications.md). It closes when a try succeeds, the circuit is reset, or when the webhook is turned off, deleted or given a new address.
- An address must be `https` on port 443. Before each request the worker resolves the name, refuses it if any answer is a private, loopback, link-local or shared address, connects to the address it checked, and does not follow redirects.

## Operations

- The connector worker needs outbound TCP 443 to the public internet. In Helm, `workerAllowedEgressCidrs` must allow it, or events fail with "couldn't connect".
- `WEBHOOK_WORKER_CONCURRENCY` sets how many workspaces one worker sends for at a time.

## Add a request or an event

1. Add it to `API_OPERATIONS` or `WEBHOOK_EVENT_TYPES`, with its fields. Published fields are a contract: add to them, never rename or remove one.
2. Add the query to `services/control-api/src/public-api.controller.ts`, or the trigger in a new migration.
3. Add its name in `lib/i18n/messages/en/developer.ts` and `ar/developer.ts`.
