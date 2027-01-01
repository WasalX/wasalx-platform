# Meta webhook apps

Set `META_WEBHOOK_APPS_FILE` on the control API to the path of a read-only JSON
configuration file. Keep one row per app in the deployment's versioned
configuration. The API validates the registry on startup and holds a snapshot
until restart. The registry must include `META_APP_ID` with the same secret
reference as `META_APP_SECRET_REFERENCE`. The API resolves that row's verification
token on startup and requires it to match `META_VERIFY_TOKEN`. The file contains
sidecar references only.

```json
{
  "schemaVersion": 1,
  "apps": [
    {
      "appId": "10001",
      "secretReference": "secret://example/meta/10001/hmac",
      "verifyTokenReference": "secret://example/meta/10001/verify"
    },
    {
      "appId": "10002",
      "secretReference": "secret://example/meta/10002/hmac",
      "verifyTokenReference": "secret://example/meta/10002/verify"
    }
  ]
}
```

For each app, set the callback to the control API's
`/webhooks/meta/apps/<appId>`. Give each app its own Meta app secret and
verification token. In the sidecar, use `hmacKey` or `value` for each referenced
secret and use a verification token of at least 16 bytes. During webhook requests,
the control API resolves only the credential for the requested app and method.

The tenant's existing Meta webhook route must have the app's HMAC secret
reference. The API admits events only to matching routes and records the app ID
on queued events. Apply migrations and update both the control API and connector
worker before enabling the registry. When the registry is enabled,
`/webhooks/meta` selects the registered `META_APP_ID`. Without a registry, the
existing callback uses the single-app environment configuration.

The registry configures webhook ingress for existing app-bound connections.
Embedded Signup, outbound app selection, and the data-deletion callback still
use the environment's default app.

## Apps saved in the console

An operator can add, change or switch off apps under **Settings** in the operator
console. A saved app takes effect on the next webhook, without a restart, and
replaces the file's row for the same app ID. The main app, `META_APP_ID`, always
comes from the server configuration. The console stores sidecar references only.
Before it switches an app on, it checks that the sidecar can resolve both
references. Without a file, `/webhooks/meta` keeps using the single-app
environment configuration, and saved apps use `/webhooks/meta/apps/<appId>`.

## Instagram and Messenger registrations

The server-only `loadMetaSocialApps()` loader reads `META_SOCIAL_APPS_FILE`.
Use the same read-only version 1 [JSON format](../tests/fixtures/meta-social-apps.json)
for the control API and connector worker. An unset path exposes no modes and
trusts no references. WhatsApp settings and console webhook rows never supply
defaults. Loading registrations alone enables no routes, adapters or rollout.

- Set one canonical HTTPS `portalOrigin`. Each unique app has an `appId`,
  `graphVersion` and two exact sidecar references under
  `secret://platform/meta-social/<appId>/`. Use `app-secret` for
  `secretReference` and `verify-token` for `verifyTokenReference`.
  Store each as a separate `hmacKey` or `value` of 16–4096 printable ASCII
  characters without spaces. Keep plaintext out of the file.
- Assign each provider and login mode pair at most once, including disabled
  entries. Page modes can share an app. Set an explicit boolean `enabled` and
  an absolute `callbackPath` for each pair. Register the exact concatenated
  redirect URL with Meta. Invalid or ambiguous files fail as a whole.
- Expose only `availability` to authorized setup clients, subject to the
  separate rollout gate. Use `MetaSocialSetupSelection` from
  `@wasalx/core/meta-social-setup` for the chosen pair and `accountId`.
  Instagram Page OAuth also requires `pageId`. Messenger uses its Page as
  `accountId`. Supply IDs as 5–32 decimal digits without leading zeros.

Build `metaSocialOAuthContext` at start and callback from the current snapshot,
the authorized actor and versioned tenant connection, and the original selection.
After one-time state consumption, bind `resolveMetaSocialAppSecret` to that
attempt for the reservation. On the worker, pass `trustedExactReferences()`
to the sidecar resolver and use `metaSocialWebhookResolver` only after verifying
the active grant against the route. Reload both snapshots together when config
changes. A changed app ID or Graph version requires a fresh OAuth binding.

### Portal OAuth integration

[Server handlers](../lib/meta-social-oauth.server.ts) expose no routes. Wire
them only after the authenticated control endpoints and rollout gate exist.
Both legs require HTTPS, the same Portal login and `connection:write`.

- Pass a CSRF-protected JSON POST to `startMetaSocialPortalOAuth(request, start)`.
  Supply `{ connectionId, expectedVersion, selection }` with the stage receipt's
  `version` as `expectedVersion` and the validated `MetaSocialSetupSelection`.
  `start({ tenantId, userId }, setup)` returns the control-issued authorization
  URL string. Navigate to the returned JSON `authorizeUrl` on success.
- Pass the registered GET to `completeMetaSocialPortalOAuth(request, complete)`.
  `complete({ tenantId, userId }, setup, callback)` receives the original setup
  and a `URLSearchParams`. Preserve all ordered pairs, including duplicates and
  errors, in the authenticated POST body to Control. Resolve only on successful
  activation and throw on any other outcome. The browser returns to Connections.
- Verify the expected actor against the current session in the transport.
  Control must reauthorize the connection and version, rebuild the registration
  and verify the selection before atomically consuming the bound digest, even
  for denials. The ten-minute sealed cookie recovers context only. Never log
  URLs, cookies, bodies or upstream diagnostics, including at ingress.

## Instagram and Messenger grant publication

Bind [`createMetaSocialOAuthControl`](../services/control-api/src/meta-social-oauth-control.ts)
to the authenticated Control principal and request ID on each leg. Pass the
Portal actor for comparison and the original `{ connectionId, expectedVersion,
selection }` to both methods. Only an unreserved version 1 stage is eligible.
`start` returns the authorization URL. Pass every callback pair to `complete`
as `URLSearchParams`, including repeated fields and provider errors. It
consumes state before reservation or exchange and returns no registration.

Supply the current in-memory app snapshot, shared `recordAttempt` and
`issueMessagingWebhookRoute` SQL helpers, and a trusted server-side
`onCommitted` handler. Keep the one-time registration out of responses and
logs. A failed handoff after commit requires route recovery. Never retry the
OAuth code or undo the published grant. An uncertain commit releases no token.

After OAuth verification, the account claim owner passes the reserved connection,
verified binding and adapter settings to `createMetaSocialActivation(issueRoute)`
on its existing tenant transaction. The callback issues the shared webhook
route on that client and returns `true` on success. Propagate errors through
the transaction and discard any one-time registration on rollback. Release
the registration only after the claim owner commits adoption.

The active revision owns the grant proof. It includes the app, account and
optional Page IDs, provider and login mode, Graph version, credential rotation
reference, catalog and connection versions, and issue and expiry times in UTC
epoch seconds. Only Page OAuth allows an absent expiry. The proof follows the
revision's retention, legal holds and deletion. The audit records the actor,
request and internal identifiers without account IDs or credential references.

`createMetaSocialGrantLoader(client)` reads the proof under the worker's tenant
transaction. A changed connection version invalidates the grant even if the
connection later returns to working state. The registry still needs a separate
authorization check at dispatch. These helpers do not enable an endpoint or
start traffic.

### Read-only Instagram and Messenger health

Bind [`createMetaSocialHealth`](../services/control-api/src/meta-social-health.ts)
to the current Control principal and request ID. Supply the SQL-only
`inspectMessagingWebhookRoute` dependency. Call `check({ tenantId, userId },
{ provider, connectionId, expectedVersion })` for one active connection.
The caller needs `connection:write` and recent MFA. Control checks the live
membership, catalog, adopted claim, registration, grant and route before and
after Graph reads, with no SQL transaction spanning network calls.

`VERIFIED` means Graph verified the token and account. Display `subscribed`
and `routeActive` independently. Neither proves delivery. `expiresAt` is the
earliest known deadline in UTC epoch seconds, or `null` for no known deadline.
`PROBE_FAILED` covers credential and provider failures. `UNAVAILABLE` covers
denied, uncertain or changed bindings. Never clear a pending Page write,
refresh credentials or attempt repairs from this check.
