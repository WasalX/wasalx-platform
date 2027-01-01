# Development commands

How to set up, run and test WasalX locally. Release checks run in [CI](../DELIVERY.md#checks). See the [guide to driving the running app](verification.md).

- Set up with a supported Node.js version and the pnpm version pinned in [package.json](../package.json). Run `corepack enable` and `pnpm install --frozen-lockfile`.
- Use `pnpm run docker:up` for the fixture-backed local stack. Supply the required development values from [.env.example](../.env.example) in a local environment. The stack includes PostgreSQL, Redis, the secret sidecar, the control API, and workers. Use `pnpm run docker:down` to stop it.
- Use `pnpm run dev` to run the portal from source with the dependencies needed by the journey. The full Compose profile adds Keycloak, object storage, provider adapters, and Zammad. Start it with `docker compose -f compose.yaml -f compose.full.yaml --profile full up --build`. Use disposable data and supply the values required by that profile.
- WasalX images use the repository pnpm pin. Partial workspace installs and deployments set [allowUnusedPatches](https://github.com/pnpm/pnpm/blob/v11.21.0/pnpm11/patching/config/src/verifyPatches.ts) in their container copy of the workspace manifest. The root lockfile still binds patches for installed packages. The portal image build checks both installed security patches. The full Zammad image reads the toolchain pin from its upstream Zammad image. Image builds package linked workspace dependencies with their production dependencies and check imports in the final image.
- Build the portal with `pnpm run build` and the services with `pnpm run build:services`.
- For affected checks, run `pnpm run check:changed` (backed by [ci-selection.mjs](../scripts/ci-selection.mjs); pass `--dry-run`, `--json`, or `--base <ref>` to inspect without running). A TypeScript-only edit runs the unit tests that the dependency graph ties to it. It runs the full `pnpm run test:unit`, which needs Ruby and fetches the Zammad add-on, when an affected test needs either one or the graph finds no test for a changed file. You can also run `pnpm run lint`, `pnpm run typecheck`, and the relevant test runner directly. For one Node test file, use `node --test tests/<file>.test.mjs` after building its prerequisites.
- Run `node --test tests/e2e-prerequisites-identity.test.mjs` without Keycloak or a browser to verify identity setup errors. Playwright first lists the real cases without fixtures. One execution command then runs each invalid input in a separate project and worker, up to four at a time. The command must exit 1 and each project must report exactly one failure for the intended case and diagnostic, with no skips or retries.
- On Windows, put `jq` on your PATH. In Git Bash, run `jq --version` before running `node --test tests/hosted-ci.test.mjs` from the same shell.
- Run `pnpm run format <paths>` to format JavaScript, TypeScript, or CSS and `pnpm run format:check <paths>` to check formatting. See [source checks](../DELIVERY.md#source-checks) for the other languages.
- Prepare the pinned FreeMarker tool with `bash .github/run-source-style-freemarker.sh --prefetch`, then run `bash .github/run-source-style-freemarker.sh --write <paths>` to format templates. The `freemarker` source hook checks formatting and directive syntax using the cached release.
- Run `node .github/run-source-style-dockerfile.mjs --write <paths>` to format Dockerfiles. The `dockerfile-format` source hook checks formatting.
- Run `bash scripts/test-docker-stack.sh --smoke-model` to check the DEV and smoke Compose models without building images.
  After installing workspace dependencies, build the mailer with `pnpm --filter @wasalx/invitation-mailer... -r build`
  and run `bash scripts/test-docker-stack.sh --preflight` to also check startup against an isolated SMTP sink and webhook
  stand-in. The SMTP check generates a test CA with OpenSSL. The `dev-install-dryrun` PR job uses the same pinned
  Compose binary for these startup checks and the container installer checks.
- Run the root suite with `pnpm test`. Unit tests require a Ruby toolchain for the add-on. Database integration uses `pnpm run test:postgres` with disposable PostgreSQL and both admin and application database URLs. `pnpm run test:e2e` runs the application harness tests followed by Playwright Chromium with its fixture services.
- After building the unit prerequisites, run `node scripts/hosted-ci.mjs unit 1 4` through `node scripts/hosted-ci.mjs unit 4 4` to reproduce the hosted unit shards. Refresh the [timing profile](../scripts/hosted-ci-timings.json) from per-file `UNIT_TIMING` records in successful hosted runs. Measure the first shard's Compose preflight and add-on session check separately because they run before its test workers start. The runner validates the profile on startup and reports invalid fields or file keys. Only files absent from the profile use the default duration.
- Run `node --test tests/group-designation-cleanup.test.mjs` after installing dependencies to check PostgreSQL fixture cleanup without starting the database. The group designation and workspace receipt fixtures fail on cleanup errors after a successful run and preserve the original test error when both steps fail.
- The Playwright runner import-closure test requires `node` on your PATH. The corresponding-source pin test requires `/bin/bash` on POSIX systems and Git Bash installed under `ProgramFiles` on Windows.
- The isolated application E2E fixture server sends `Connection: close` on each HTTP response so Playwright pass-through requests cannot reuse sockets as the server expires them. Team pass-through failures still log the client socket and matching server events.
- Unit tests that assert on the source of a compact stylesheet read it through the [canonical CSS helper](../tests/helpers/css-source.mjs), so the assertions hold before and after Prettier formats it. Write those assertions in the helper's compact form, such as `.tabs{position:relative}`, with one top-level rule or at-rule per line.
- Browser journeys wait for the state under test. Use the [shared readiness helper](../tests/helpers/browser-readiness.mjs) for keyboard activation, bounding boxes and axe audits; import axe only through axeOnReady. Call axeOnReady without selectors for a full-page audit. In Storybook the helper also waits for the current render to finish its add-on hooks before Playwright starts axe. Measurements and audits wait for fonts and finite animations, and cancel looping animations to their base style for the rest of the page's life; an animation runs again only when its element remounts or its animation changes. Pair file-chooser keyboard activation with the listener and verify focus on the intended input. For a reload or captured request, wait for the operation's settled UI state or its matching request before navigating or reading recorded data. After a tab switch, navigation or reload that mounts a panel, wait for that panel's own read to render before changing mocked route state. The [hosted Unit guard](../tests/browser-readiness.test.mjs) checks every test and script that audits, measures or presses keys, wrappers included; a unit test pins each file-selection token, and type-only axe imports and re-exports are allowed. Activate a control with Enter, Space or `" "`, or a key computed at run time, through pressWhenReady, never a bare `locator.press(key)` or `page.press(selector, key)`. Frozen release drivers cannot import the helper; they focus as before, wait with Playwright's own checks on the same locator (`click({ trial: true })` on the same locator immediately before `locator.press`, as a statement or the previous `.then` step, and `scrollIntoViewIfNeeded()` right before `boundingBox()`), and take those reads after any screenshot so release evidence is unchanged. The guard enforces both waits, and a wait does not excuse a press or read deferred into a callback.
- After building the services and portal, run the full [signed tenant suite](../tests/multitenant-e2e.test.mjs) with `node --test --test-concurrency=1 tests/multitenant-e2e.test.mjs`. The OIDC session journeys and signed route journeys run sequentially. They share one pair of disposable containers. Each uses a separate PostgreSQL database, Redis database, identity provider, API, portal and browser. Both seed a second owner in Beta so role changes preserve an active owner. Node reports fixture startup and journey times separately. File duration includes the final container teardown.
- In signed portal integration tests, scope primary-view controls to the [hydrated workspace](../tests/e2e/tenant-view-ready.ts) and sidebar controls to the mounted shell. On the platform console, scope content to the visible main and sidebar landmarks, and locate tenant names by their cell role. Find overlays by their visible dialog role so dialogs outside the primary workspace remain reachable.
- Hosted Chromium uses synthetic fixtures to check forced-colors rendering, 390 px Arabic Meta forms, and Team loading at 390 px and 820 px. Keep the capture manifest's producer files, titles and projects aligned with the hosted shards when moving or renaming a screenshot journey.
- Slice 7 viewport checks use disposable fixtures. The administrator Playwright journeys verify group calendar saves at 390 and 820 px and Managed Groups grants at 820 px. The owner Playwright suite covers public theme and invitation fallback navigation at 820 px. The signed tenant integration suite covers tablet Group Inbox access and settings and mailbox writes against simulated providers in English and Arabic.
- In browser tests that send consecutive native scroll keys, register the scroll region's `scrollend` listener before the first key and await the event before pressing the next key. The delivery timeline exercises this sequence in English and Arabic at large text sizes.
- The Zammad mobile compatibility journey waits for the Ticket actions sheet to finish opening before clicking Ticket info. It checks that the sheet closes and the ticket information route commits before opening the WasalX operations tab.
- The Zammad mobile Groups ticket-navigation diagnostic records trusted input delivery, Vue Router outcomes, and failed browser resource types and status codes. Find it in `native-mobile-public-failure.json` on failure and in the browser job log on success.
- Run the mounted Zammad sidebar harness separately from the root suite. Use the Node.js version pinned in the [CI workflow](../.github/workflows/ci.yml). Run `pnpm run zammad:fetch` from the repository root. In `.zammad-addon/tests/zammad-sidebar-component`, run `pnpm install --frozen-lockfile` so Corepack reads the add-on's pin. Return to the repository root and run `node --test tests/zammad-sidebar-component-harness.test.mjs`.

## Workspace provider rollback replay

Run provider migrations before starting the new worker. The migration identity must be able to create the non-login `wasalx_provider_rollback_reader` role and transfer function ownership to it, or use an equivalent pre-provisioned role with that name. Keep role membership separate from `wasalx_workspace_provider_runtime`. The provider records migration checksums and recognizes the legacy removal constraint and rollback index on upgrade.

Only `workspace_provider.due_rollback_tenants(integer)` discovers work across tenants. It returns up to 25 tenant IDs, one per due operation. Claims, payload validation, fencing and audit writes run under transaction-local tenant context. A newer fence supersedes outstanding work. An expired final attempt becomes `FAILED` on the next scan, and replay never reopens a terminal operation.

Run `pnpm run test:workspace-provider` for focused checks. The PostgreSQL `sharedCore` scenario exercises the migration upgrade, forced RLS, competing claims, stale leases and terminal audit records using synthetic fixtures.

## Web chat session storage

Construct `createWebChatSessionStore(db, { tenantId, connectionId, revisionId, requestId, traceId })`
from the server-resolved binding. Use the active `WEB_CHAT` / `web-chat` revision's
`configuration` for `allowedOrigins`, `allowAnonymous` and optional `sessionTtlSeconds`.
Pass that object as `configuration` alongside the `WebChatSessionStore` callbacks
from `@wasalx/core/web-chat-session`. The connector verifies proofs before storage.
Its `signingKeyFor(scope, reference)` callback must resolve only the connector's
server-derived visitor key reference for that binding. Use `revokeSession` with the same
scoped token digest and origin for logout. Session access ends on expiry, revocation
or a connection version change. The PostgreSQL scenario is `webChatSessions`.

## Native SMS credential staging

The server-only [SMS handoff](../packages/connectors/src/sms/staging.ts) has no HTTP route or activation caller.
After the shared name and provider stage, supply `connectionId`, its `expectedVersion`, `provider`,
`configuration` and write-only `credentials`. All senders use canonical E.164. Twilio and Vonage
accept optional `additionalOptOutKeywords`. Never log the request or accept URLs, aliases, route tokens
or verification flags from the form.

| Provider | Configuration in addition to sender | Write-only fields |
| --- | --- | --- |
| `twilio-sms` | `accountSid`, optional `signing` with `keyId` and `algorithm` | `token`, plus `hmacKey` exactly when signing is configured |
| `vonage-sms` | `signedWebhooks` must be `HMAC_SHA256` | Eight-character `apiKey`, `token`, `hmacKey` |
| `unifonic-sms` | `accountId` and registered `senderId` | AppSid in `token`, dedicated report header secret in `hmacKey` |

Bind `reserve` to `reserveMessagingConnection` with the authenticated actor and request.
The trusted verifier must independently authenticate the account with those credentials and confirm
the reserved sender and callback mode. Unifonic supports delivery reports only. Leave setup disabled
where verification is unavailable. Twilio additionally needs the shared issuer to preissue a token
and digest for the exact reservation. Pass the new reservation version to `stageMessagingCredentials`
with one primary record. Only the provisioning receipt (connection ID, provider, channel, state and
version) is serializable. Keep the stage ID, revision settings and optional route digest server-side.

Before enabling traffic, the shared lifecycle must recheck ownership and verification, atomically
adopt the exact primary reference for the revision and bind the same route digest. Never substitute
a freshly issued Twilio token. Require the worker to compare the stored token with the locked
active route before sending. Treat an uncertain write as pending cleanup and do not replay it.

## Request limits

The invitation mailer uses separate bounded claim budgets for invitations and
staff notifications. Set `INVITATION_MAILER_INVITATION_BATCH_SIZE` and
`INVITATION_MAILER_NOTIFICATION_BATCH_SIZE` independently when one workload
needs different throughput. Both default to `INVITATION_MAILER_BATCH_SIZE` and
remain capped at 100 jobs per drain.

The control API counts requests in Redis under `wasalx:rate:*`, so its Redis ACL user needs access to that prefix. When Redis is unavailable, replicas count member requests locally. API key, invitation email, provider ping and public address checks fail closed with `503 RATE_LIMIT_UNAVAILABLE` and `Retry-After`. A quota denial returns `429 RATE_LIMITED` and `Retry-After`. Only quota denials increment the key’s quota counter.

- **Members:** `RATE_LIMIT_MEMBER_PER_MINUTE` (1,200) requests for each member of a workspace, and for each API key unless the key has its own limit. A rotated key counts toward the workspace limit while it remains usable. Revoking the old key ends that overlap immediately and leaves its successor active. Zero-grace rotation works at the limit.
- **Invitation email:** `RATE_LIMIT_INVITATIONS_PER_HOUR` (200) invitations and resends for each workspace.
- **Custom provider pings** share `RATE_LIMIT_PROVIDER_PINGS_PER_MINUTE` (10, range 1–60) across workspace administrators.
- **Public callers:** an internet address with `RATE_LIMIT_PUBLIC_FAILURES_PER_MINUTE` (120) rejected requests is blocked for the rest of the minute. Accepted requests, such as signed webhooks, do not count. Private addresses are exempt.

`TRUSTED_PROXY_HOPS` (1) is the number of proxies in front of the API. Set these through `apiRateLimits` in the Helm values.

## Stage a messaging connection

Portal callers use `stageMessagingConnection(input, mutationHeaders)` from `app/channels/messaging-stage-client.ts`. It sends one JSON POST to `/api/messaging/connections/stage` with the session CSRF header. The Portal authenticates the workspace and forwards the request to `POST /v1/messaging/connections/stage`. The control API requires a tenant bearer token, `x-wasalx-tenant-id`, active membership with `connection:write` and recent MFA.

Send `{"provider":"slack","name":"Support"}` or another provider from [the shared setup schema](../packages/core/src/messaging-providers.ts). Only `custom_http` requires and accepts `channelType`, for example `{"provider":"custom_http","channelType":"SMS","name":"Alerts"}`. Query parameters and extra fields, including identity, permissions, credentials and references, are rejected.

HTTP 201 returns only `{"connectionId":"<uuid>","version":1}`. Each successful POST creates a new `PROVISIONING` connection and records `messaging.connection.staged`. Do not automatically retry after an uncertain response. A 403 with `REAUTHENTICATION_REQUIRED` requires fresh authentication. A 409 indicates a setup conflict. Staging does not reserve credentials, contact a provider, publish a route or activate delivery.

## Custom provider request bodies

Outbound requests use JSON by default. To send a form, set one static `Content-Type` header in `outbound.headers` to `application/x-www-form-urlencoded` with an optional `charset=utf-8`. Header names and media types are case-insensitive. Templates, authentication and idempotency headers cannot set the content type.

The mapping preview shows the rendered fields. For forms, supply a nonempty flat object with nonblank field names and string, boolean or finite number values. Use an empty string for a blank value. The connector URL-encodes the fields once, checks `maxRequestBytes` against the encoded bytes before any network call and passes that same string to the signing transport.

## Custom HTTP provider revisions

Use `/v1/custom-providers/:connectionId` with a bearer token, the workspace
header `X-WasalX-Tenant-Id` and `connection:write`. Use lowercase UUIDs.
Onboarding must already have provisioned the custom HTTP connection, its
adapter and a paused webhook route. These calls never provision credentials
or contact the provider.

Start with `GET /revisions` to obtain
`{connectionId, version, state, activeRevisionId, revisions, nextBefore}`.
An empty list still includes the connection version. Each entry contains
`{revisionId, revisionNo, state, published}` in descending revision order.
Keep revision numbers as decimal strings. Pass a non-null `nextBefore` as
`before` to fetch strictly older revisions. The optional `limit` is 1–100
and defaults to 25. A published draft stays in `DRAFT` until activation.

Each POST requires recent authentication with MFA and a JSON object of at most
65,536 bytes. Include the current connection version as a positive integer
`expectedVersion` and only the additional fields listed below.

| POST path | Additional fields | Effect |
| --- | --- | --- |
| `/create` | `configuration` | Save the first draft on the existing connection. |
| `/draft` | `configuration` | Append a new draft without changing live traffic. |
| `/publish` | `revisionId` | Publish the latest draft. |
| `/activate` | `revisionId` | Activate the latest published draft or resume the paused active revision. |
| `/pause` | None | Pause the active connection. |
| `/rollback` | `revisionId` | Copy a compatible retired revision with current credentials. |
| `/rotate` | `field`, `reference` | Replace an existing auth field or the `webhook` signing reference. |

Supply `configuration` as [the shared binding](../packages/core/src/custom-http.ts)
`{definition, webhookSecretRef}`. Use only [credential references](../packages/core/src/secret-reference.ts)
scoped to this tenant, connection and field. The lifecycle sets the stored
schema version. Successful writes return HTTP 200 with
`{connectionId, version, state, revisionId, activeRevisionId}`. Keep the
returned version for the next write. Neither read nor write responses include
the definition or references. HTTP 400 indicates invalid input, 403 requires
permission or renewed authentication, and 404 indicates an unavailable
connection in this workspace. On HTTP 409, refresh revision metadata and
reconcile the intended change before submitting again.

## Custom provider draft ping

Workspace owners and admins with `connection:write` can POST `{"url":"<outbound HTTPS URL>"}` (up to 2,048 characters) to `/v1/custom-providers/test-ping` before saving a draft. Only the origin receives a single `HEAD /` over port 443. The five-second deadline includes DNS and TLS. All addresses must be public. The connection targets the first validated IP directly and keeps the provider hostname for TLS certificate verification and the HTTP `Host` header. The probe omits the configured path, query, headers and credentials and never follows redirects.

HTTP 200 returns only `{status, latencyMs, code}`. `REACHABLE` means the origin replied, including 4xx and 5xx responses. It provides no assurance about credentials or message delivery. A 3xx returns `REDIRECT_BLOCKED`. Other diagnostics have null status (`INVALID_URL`, `PRIVATE_ADDRESS`, `DNS_FAILED`, `TIMEOUT`, `CONNECTION_FAILED`). The tenant audit records the same diagnostics without the URL. Malformed bodies return 400.

## Internal Instagram and Messenger setup

After one-use state consumption, the server's `reserve(attempt)` calls `reserveMessagingConnection` with the authenticated principal, request ID, provider, connection ID and expected version. Pass its receipt and the frozen attempt to [reserveMetaSocialSetup(deps, attempt, receipt)](../services/control-api/src/meta-social-setup.ts). Supply the tenant database, actor, request ID, registered app secret lookup, provisioning and credential services. The returned reservation implements [the OAuth callback contract](../services/control-api/src/meta-social-oauth-callback.ts). Public setup stays disabled.

The single `STAGED` receipt commits before the OAuth credential write. PostgreSQL sets the write deadline to one minute before the receipt expires to allow for clock skew. Supply `storeMessagingCredential(reference, payload, writeBefore)` with the deadline as a UTC ISO string. The sidecar must enforce it on `/v1/store-staged`. Keep the owned `meta/rotations` reference. Never fall back to `/v1/store` or retry an uncertain write. An unacknowledged stage stays eligible for cleanup at expiry.

A committed claim serializes subscription changes across both providers for an app and Page. Instagram Login and Page-linked Instagram compete for the same app and Instagram account. Messenger can share a Page with one linked Instagram connection in the same workspace after adoption. Before a Page POST the setup commits `WRITING`. Only a confirmed success restores `CLAIMED`. Timeout, crash and expiry retain exclusive ownership until positive reconciliation. Never replay or release an uncertain write based on a timer or a single read. Abort never unsubscribes the Page.

Supply [createMetaSocialActivation(issueRoute)](../services/control-api/src/meta-social-activation.ts) as `activate(client, receipt, binding, settings)`. It publishes the active revision, exact reference and verified binding under the held connection and claim locks. The route issuer must use the same SQL client. The [active-grant loader](../services/connector-worker/src/meta-social-grants.ts) verifies ownership and expiry independently. State storage, verified disconnect and dispatch remain separate.

## Instagram and Messenger worker bindings

[The registry factory](../services/connector-worker/src/meta-social-registry.ts) takes a locked canonical route and resolves its active OAuth grant independently. Supply the grant projection with expiry in Unix seconds, the app verification secret resolver, the worker secret resolver and a transactional `authorizeAndSend`. The latter must check conversation and comment ownership, reserve each delivery ID and request hash, and reconcile uncertain sends before retry. For Messenger the grant's Page is the account itself. Only linked Instagram settings include a separate Page ID.

Use `createMetaSocialVerifier` for challenge handling and signed events. It only needs the grant and app verification dependencies. After compiling the worker, run `node --test tests/meta-social-registry.test.mjs tests/meta-social-adapter.test.mjs` against simulated Graph responses.

## Native SMS outbox

Pass the locked canonical scope and `{ client, job, route }` to [createSmsRegistryFactory](../services/connector-worker/src/sms-registry.ts)'s returned function once per delivery. Keep the tenant transaction and STOP lock through settlement. The job includes the delivery ID, lease and attempt number. Only the send callback may query the client. The route includes the delivery ID, source row UUID and external ID. Settings and the secret reference stay in the scope. Never reuse a registry or replay uncertain submissions. This factory is not installed in the dispatcher yet.

Use [native SMS settings](../services/connector-worker/src/sms-binding.ts) without tenant, connection or callback fields. The shared `zammadHandoff.groupId` stays outside carrier settings. The only credential lookup is the active revision's exact secret record. Store the Twilio Auth Token, Vonage API secret or Unifonic AppSid in `token`, the Vonage key in `apiKey`, and separate callback signing secrets in `hmacKey`. For Twilio, provisioning must supply the issued `routeToken` securely in that record and update it on rotation. The worker checks its SHA-256 digest against the locked active route and builds the status callback from the trusted HTTPS public origin. Keep tokens and URLs out of revision JSON and logs.

## Background tenant sync

Each control API replica syncs several workspaces at once, so one unreachable help desk does not hold up the rest. Work inside a workspace stays serial.

- `NATIVE_MEMBERSHIP_SYNC_CONCURRENCY` (4, from 1 to 8) workspaces for member accounts and invited teams.
- `NATIVE_ROUTING_SYNC_CONCURRENCY` (4, from 1 to 8) workspaces for routing.
- `HELP_DESK_TIME_ZONE_SYNC_CONCURRENCY` (2, from 1 to 4) workspaces for the help desk time zone.

Member and time zone sync each hold a database connection per workspace while the help desk answers. Keep their sum well below `DATABASE_POOL_SIZE`.

The connector worker reuses a resolved secret in memory for `SECRET_CACHE_TTL_MS` (15000, from 0 to 300000). A secret rewritten under the same reference can stay in use that long. 0 reads the sidecar on every lookup.

For native messaging credentials, create `bindMessagingSecretResolver(resolver, binding)` inside the operation that locks and verifies the active revision. Pass the trusted tenant, connection, provider, revision ID and reserved `secretReference` from that read. Never build this binding from a job or webhook payload or reuse the callback across operations. The provider can request only that versioned reference. Pending reads and cached values are scoped to the revision. Keep the worker's exact allowlist restricted to configured WAHA references.

## Case workspace health

Set `ZAMMAD_HEALTH_CHECK_INTERVAL_SECONDS` on the control API to change how often
it checks each active tenant's working Zammad instance. The default is 300
seconds. The setting accepts integers from 60 to 3600 seconds and applies to
the whole installation. In Helm, set `api.zammadHealthCheckIntervalSeconds`.
Keep the value consistent across control API replicas.

The worker verifies the workspace using the add-on's authenticated service
readiness endpoint. A successful check refreshes `last_healthy_at`. A failed
check retains that timestamp and reports `DEGRADED` in the health API while the
workspace remains eligible for a later check. Changes between `WORKING` and
`DEGRADED` appear as `workspace.health_changed` in tenant audit history.

When the Helm provisioner is enabled, the chart sets
`ZAMMAD_HEALTH_SERVICE_SUFFIX` from the release namespace and the cluster DNS
domain (`managedWaha.clusterDomain`). The worker derives the Service name from
the tenant UUID. It calls the same-namespace Service on port 80, which forwards
to the managed nginx pod on TCP 8080 under the existing network policies.
It never follows redirects or falls back to ingress. Keep the suffix unset for
external workspaces, which use their registered origin and require HTTPS in
production. Both paths require an authenticated response with the expected
tenant ID, instance ID and installed package.

Each API replica selects the most overdue work first and refills up to 16
concurrent checks as they finish. Every five seconds, an idle scheduler starts
another sweep of up to 100 tenants, counting any checks still in flight toward
both limits. PostgreSQL grants a 60-second lease. The worker measures its 30-second outbound budget from before the claim on a
monotonic clock. A late claim cannot start credential resolution or a request.
Only the current unexpired lease can finish a check and record a transition.

`GET /v1/health` includes `check_interval_seconds`, `stale_after_seconds`, and
`stale` in the `zammad` object. A reading more than three intervals old is
stale. A registered workspace with no successful reading is stale immediately.

## Synthetic DEV qualification fixtures

Use the command on the host of an approved synthetic DEV or disposable full Compose stack. Run it after the stack's `zammad-activation` job succeeds. In **WasalX Qualification Workspace**, sign in as the synthetic owner, enable account linking, and finish **WasalX automation access** setup. Choose an active Zammad support team the owner can read and the automation identity can create tickets in. Use that team's numeric ID from the routing catalog.

```sh
node scripts/dev-install/seed-qualification-fixtures.mjs --synthetic-dev <compose-project> <zammad-group-id>
```

The command adds two synced group snapshots, routing rules and team bindings, three historical delivery records, and English and Arabic Inbox tickets with native articles. It reuses the same records on subsequent runs. The fixture connection is revoked and the delivery records have terminal or sent states. **WasalX Isolation Workspace** stays available for empty-state checks.

After seeding, verify Inbox and the routing catalog as the linked owner, then check Groups and Deliveries in English and Arabic. Switch to **WasalX Isolation Workspace** to verify the empty groups and deliveries lists. The PostgreSQL CI scenario checks both seed runs and tenant visibility using a simulated native ticket receipt.
