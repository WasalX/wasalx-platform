# Verify the running app

Use a disposable test environment with Playwright Chromium. See [development setup](development.md) for prerequisites and stack commands.

From the repository root, run:

```sh
pnpm run test:e2e
```

The runner builds and starts the portal with synthetic fixtures and drives the five tenant roles in English and Arabic. It writes one Playwright JSON report per locale and role to `output/playwright/application/<locale>/results/<role>/report.json`. An English-only run uses `application-en` in place of `application`. Check the exit status and the results from that run.

These results are simulated-provider evidence. For a change, verify the affected journey and its outcome in the running app. For a fix, record the failing case before the change and the passing case after it, then rerun it on `main` after merge.

For tenant workspace journeys, `waitForTenantView` waits for the access-verified, hydrated shell and the requested primary view to commit, then returns the active workspace locator. Scope primary-view controls to that locator so hidden streaming copies under `body` cannot match. Use role and accessible name where available. Sections that load independently expose their own loading and enabled states.

For control API actions with canonical UUID fingerprints, keep the same idempotency key when retrying with a different spelling of the same UUID. A legacy receipt that used a mixed-case fingerprint can still be recovered using its original spelling.

## Operator journeys

The [tenant workspace](../app/app/page.tsx) and [platform console](../app/platform/page.tsx) have separate sessions. Access-only entries describe the permission or read-only state the test checks.

Audit, Meta usage, and Meta statement CSV downloads begin with one UTF-8 byte-order mark so spreadsheet apps can recognize Arabic text as UTF-8. This includes Meta usage exports from the platform console.

| Role | Inbox and groups | Connections | Client routing | Rules and workflows | Case handoff and deliveries | Team, support and privacy | Audit | Platform operations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tenant_owner` | [Open exact inbox record](../tests/e2e/application.spec.ts#L1701), [grant group history access](../tests/e2e/application.spec.ts#L1504) | [Connect and recover data services](../tests/e2e/application.spec.ts#L492), [recover Meta signup](../tests/e2e/application.spec.ts#L94) | [Save and reconcile queue defaults](../tests/e2e/application.spec.ts#L45) | [Clone a rule draft](../tests/e2e/application.spec.ts#L210), [publish and bind a ticket workflow](../tests/e2e/application.spec.ts#L2051) | [Follow linked cases](../tests/e2e/application.spec.ts#L1701), [retry a delivery](../tests/e2e/application.spec.ts#L1636) | [Invite a member, review support access and request a privacy export](../tests/e2e/application.spec.ts#L1837) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| `tenant_admin` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858), [group configuration control](../tests/e2e/application.spec.ts#L1876) | [Connect and recover data services](../tests/e2e/application.spec.ts#L492), [recover Meta signup](../tests/e2e/application.spec.ts#L94) | [Save and reconcile queue defaults](../tests/e2e/application.spec.ts#L45) | [Configure and simulate a bot flow](../tests/e2e/application.spec.ts#L974) | [Retry a failed handoff](../tests/e2e/application.spec.ts#L41) | [Invite control and read-only support and policy](../tests/e2e/application.spec.ts#L1876) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| `supervisor` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Inspect workflow execution and recover](../tests/e2e/application.spec.ts#L974) | [Preview case preparation and retry a delivery](../tests/e2e/application.spec.ts#L1894) | [Read-only team and restricted privacy access](../tests/e2e/application.spec.ts#L1894) | [Read audit with export unavailable](../tests/e2e/application.spec.ts#L38) | not covered |
| `agent` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858), [group view control](../tests/e2e/application.spec.ts#L1919) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Inspect workflow execution and recover](../tests/e2e/application.spec.ts#L974) | [Retry a failed handoff](../tests/e2e/application.spec.ts#L41), [view deliveries with restricted controls](../tests/e2e/application.spec.ts#L1919) | [Settings access denied](../tests/e2e/application.spec.ts#L1919) | [Audit access denied](../tests/e2e/application.spec.ts#L38) | not covered |
| `auditor` | [Inbox navigation unavailable](../tests/e2e/application.spec.ts#L858) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Read execution history with restricted controls](../tests/e2e/application.spec.ts#L974) | [Review redacted deliveries](../tests/e2e/application.spec.ts#L1932), [handoff retry unavailable](../tests/e2e/application.spec.ts#L41) | [Review privacy policy read-only](../tests/e2e/application.spec.ts#L1932) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| Platform operator | not covered | not covered | not covered | not covered | not covered | [Recover support access conflicts](../tests/e2e/platform-operations.spec.ts#L359), [review Meta deletion](../tests/e2e/meta-deletion-operator.spec.ts#L45) | not covered | [Create a workspace](../tests/e2e/platform-operations.spec.ts#L141), [drain and reactivate a worker](../tests/e2e/platform-operations.spec.ts#L252), [recover a tenant suspension conflict](../tests/e2e/platform-operations.spec.ts#L828) |

Storybook exercises inbox replies and group messages through a generic synthetic operator in `synthetic inbox operators complete browser journeys` and `synthetic groups operators complete browser journeys`. The signed-in platform checks run in the platform operator CI job. [Storybook spec](../tests/visual/inbox-synthetic.spec.ts#L10) · [CI jobs](../DELIVERY.md#checks)

The tablet routing journey runs at 820 px in English and Arabic. It verifies the draft and activation messages, checks that cancelling activation leaves the draft unchanged, and reads back the active and retired versions from the fixture API. [Tablet routing journey](../tests/e2e/slice-four-tablet.fixture.ts#L167)

The synthetic Inbox journey verifies that a recovered conversation receives heading focus when its detail appears and that a slow conversation load preserves focus the operator moved to another control. The journey runs in English and Arabic. [Inbox browser journey](../tests/inbox-browser.mjs)

The Slice 1 Inbox fixture also checks, as an agent, that a background list refresh leaves the open conversation mounted: the same heading element, focus and draft in the reply box, and scroll position, with no loading state. The Settings controls journey runs as a tenant administrator in English and Arabic at desktop and 390 px. It checks the 24 px MFA role checkboxes inside labels of at least 36 px, or 44 px on a touch pointer, Settings tab arrow keys in the reading direction, and select chevrons at the inline end. The owner-only DELETE confirmation fields are not covered there. [Inbox journey](../tests/e2e/slice-one-inbox.fixture.ts) · [Settings controls journey](../tests/e2e/settings-controls.fixture.ts)

Slice 1 runs Inbox pagination, stale reply recovery, routing activation cancel and retry, and direct auditor Inbox denial at 820 px in English and Arabic. The Inbox fixture checks rejected attachments before any upload or reply request, compares a downloaded file with the saved upload bytes, and verifies that the 390 px list recovers from an initial 503 with stable toolbar and list positioning. The Arabic ticket workflow fixture checks that a two-digit destination shows Arabic-Indic digits and keeps its step ID through save and reload. [Inbox journey](../tests/e2e/slice-one-inbox.fixture.ts) · [Routing journey](../tests/e2e/slice-one.fixture.ts) · [Ticket workflow journey](../tests/e2e/ticket-event-workflows.fixture.ts)

The Meta cost browser specs mock `/api/meta-costs` and verify the tenant screens only. For `tenant_admin` and `auditor` they check an invalid period, the UTC month boundary in a non-default time zone, and statement history, breakdown and export failures that show only the generic message and recover on retry. The cost and statement screens also run at 820 px in English and Arabic. Signed sessions against the control API and PostgreSQL deny `supervisor` and `agent` on every `/api/meta-costs` route and on the matching control API routes without writing audit, and keep account lists and reads inside the session's workspace. Tenant A's usage rows and published statement come from the real Meta cost producers. Tenant A reads them on every route, and tenant B gets empty results or 404 for A's identifiers. [Usage journey](../tests/e2e/meta-cost.spec.ts) · [Statement journey](../tests/e2e/meta-cost-statements.spec.ts) · [Tablet journey](../tests/e2e/slice-five-tablet.fixture.ts) · [Signed access](../tests/support/signed-meta-cost-access.fixture.mjs) · [Signed isolation](../tests/support/signed-meta-cost-isolation.fixture.mjs)

PostgreSQL integration verifies platform operator retries for provisioning, support access, metering and Meta routing reviews. See the [operator UUID replay fixture](../tests/operator-uuid-replay-postgres.mjs) for canonical and legacy receipts.

## Group invite links

All three portal routes require a tenant administrator or owner. The path takes the WasalX group UUID. The service resolves the connection and provider from that group's tenant. The control API exposes the same routes under `/v1/groups`.

| Request | Successful response |
| --- | --- |
| `GET /api/groups/{id}/invite-link/capability` | `200 {supported, eligible}`. Unsupported providers and environments return two false flags. A registered adapter checks eligibility on the group's connection. |
| `GET /api/groups/{id}/invite-link` | `200 {inviteLink}` with the current bearer link. Meta generates the initial link when the group is created. |
| `POST /api/groups/{id}/invite-link/reset` | `200 {inviteLink, actionId, duplicate}`. Send the portal origin, JSON content type, CSRF header and `Idempotency-Key`. A successful same-key replay returns the current link and the original action ID without rotating it again. |

Hide invite actions unless the capability request returns exactly HTTP `200` with JSON containing boolean `supported: true` and `eligible: true`. This applies to every `4xx` and `5xx`, network failures, and non-JSON or invalid JSON bodies.

| Status | Capability | Read | Reset |
| --- | --- | --- | --- |
| `400` | Invalid group UUID. | Invalid group UUID or invalid provider request. | Invalid group UUID, idempotency key or provider request. |
| `401` | Missing or expired session. | Missing or expired session. | Missing or expired session. |
| `403` | Role lacks group write access. | Role lacks group write access. | Role lacks group write access, or the origin, content type or CSRF check failed. |
| `404` | Group or resolved connection is missing or outside the tenant. | Same. | Same. A replay can also lose its original group target. |
| `409` | Ordinary provider or eligibility denials result in `200` with false flags. | Unsupported provider or unmet provider prerequisites. | Unsupported provider, unmet prerequisites, a read-only demo, or one of the receipt conflicts below. |
| `500` | Unexpected service or portal error. | Same. | Same. |
| `501` | An environment without the managed service returns `200` with false flags. | The environment does not implement invite reads. | The environment does not implement invite resets. |
| `502` | The control API returned an invalid response to the portal. | Invalid upstream response or a terminal provider failure outside the other mappings. | Invalid upstream response or a terminal provider failure outside the other mappings. |
| `503` | The service could not resolve or check the connection credentials. Temporary provider probe results can also return `200` with `eligible: false`. | The service could not resolve the credentials, verify eligibility or complete the provider read. | The service could not verify prerequisites, confirm the provider outcome or finalize the reset receipt. |

A provider prerequisite conflict includes an inactive connection or session, unaccepted Groups disclosure, invalid credentials or proof, provider permissions and eligibility, or a credential context change. Reset receipt conflicts cover four cases:

- The key belongs to a different operation or target.
- The action is still running.
- The previous action failed, expired, or has an unknown outcome.
- The provider group bound to the original action changed.

The connection-scoped Meta read and reset under `/api/connections/{connectionId}/meta/groups/{groupId}/invite-link` and its `/reset` child use the same contract. They return `400` for an invalid connection UUID and `409` when the connection is not Meta.

Both surfaces recheck eligibility before returning a link. Successful reads and reset replays record the same audit event without the link. Portal responses use `Cache-Control: private, no-store`. Changing the UUID letter case keeps the same reset receipt. Meta invalidates old links on confirmed rotation. If the reset outcome is uncertain, reconcile with the same key and read the current link again. Keep bearer links in transient UI state and out of logs, storage and evidence.

The [signed portal integration test](../tests/multitenant-e2e.test.mjs) uses a disposable provider stub. [Meta Groups API reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference#get-and-reset-group-invite-link)
