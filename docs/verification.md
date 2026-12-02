# Verify the running app

Use a disposable test environment with Playwright Chromium. See [development setup](development.md) for prerequisites and stack commands.

From the repository root, run:

```sh
pnpm run test:e2e
```

The runner builds and starts the portal with synthetic fixtures and drives the five tenant roles in English and Arabic. It writes one Playwright JSON report per locale and role to `output/playwright/application/<locale>/results/<role>/report.json`. An English-only run uses `application-en` in place of `application`. Check the exit status and the results from that run.

These results are simulated-provider evidence. For a change, verify the affected journey and its outcome in the running app. For a fix, record the failing case before the change and the passing case after it, then rerun it on `main` after merge.

## Operator journeys

The [tenant workspace](../app/app/page.tsx) and [platform console](../app/platform/page.tsx) have separate sessions. Access-only entries describe the permission or read-only state the test checks.

| Role | Inbox and groups | Connections | Client routing | Rules and workflows | Case handoff and deliveries | Team, support and privacy | Audit | Platform operations |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `tenant_owner` | [Open exact inbox record](../tests/e2e/application.spec.ts#L1701), [grant group history access](../tests/e2e/application.spec.ts#L1504) | [Connect and recover data services](../tests/e2e/application.spec.ts#L492), [recover Meta signup](../tests/e2e/application.spec.ts#L94) | [Save and reconcile queue defaults](../tests/e2e/application.spec.ts#L45) | [Clone a rule draft](../tests/e2e/application.spec.ts#L210), [publish and bind a ticket workflow](../tests/e2e/application.spec.ts#L2051) | [Follow linked cases](../tests/e2e/application.spec.ts#L1701), [retry a delivery](../tests/e2e/application.spec.ts#L1636) | [Invite a member, review support access and request a privacy export](../tests/e2e/application.spec.ts#L1837) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| `tenant_admin` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858), [group configuration control](../tests/e2e/application.spec.ts#L1876) | [Connect and recover data services](../tests/e2e/application.spec.ts#L492), [recover Meta signup](../tests/e2e/application.spec.ts#L94) | [Save and reconcile queue defaults](../tests/e2e/application.spec.ts#L45) | [Configure and simulate a bot flow](../tests/e2e/application.spec.ts#L974) | [Retry a failed handoff](../tests/e2e/application.spec.ts#L41) | [Invite control and read-only support and policy](../tests/e2e/application.spec.ts#L1876) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| `supervisor` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Inspect workflow execution and recover](../tests/e2e/application.spec.ts#L974) | [Preview case preparation and retry a delivery](../tests/e2e/application.spec.ts#L1894) | [Read-only team and restricted privacy access](../tests/e2e/application.spec.ts#L1894) | [Read audit with export unavailable](../tests/e2e/application.spec.ts#L38) | not covered |
| `agent` | [Open an empty inbox](../tests/e2e/application.spec.ts#L858), [group view control](../tests/e2e/application.spec.ts#L1919) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Inspect workflow execution and recover](../tests/e2e/application.spec.ts#L974) | [Retry a failed handoff](../tests/e2e/application.spec.ts#L41), [view deliveries with restricted controls](../tests/e2e/application.spec.ts#L1919) | [Settings access denied](../tests/e2e/application.spec.ts#L1919) | [Audit access denied](../tests/e2e/application.spec.ts#L38) | not covered |
| `auditor` | [Inbox navigation unavailable](../tests/e2e/application.spec.ts#L858) | [Read-only data services and refresh](../tests/e2e/application.spec.ts#L492) | [Read-only queue sync and refresh](../tests/e2e/application.spec.ts#L45) | [Read execution history with restricted controls](../tests/e2e/application.spec.ts#L974) | [Review redacted deliveries](../tests/e2e/application.spec.ts#L1932), [handoff retry unavailable](../tests/e2e/application.spec.ts#L41) | [Review privacy policy read-only](../tests/e2e/application.spec.ts#L1932) | [Download redacted CSV](../tests/e2e/application.spec.ts#L38) | not covered |
| Platform operator | not covered | not covered | not covered | not covered | not covered | [Recover support access conflicts](../tests/e2e/platform-operations.spec.ts#L359), [review Meta deletion](../tests/e2e/meta-deletion-operator.spec.ts#L45) | not covered | [Create a workspace](../tests/e2e/platform-operations.spec.ts#L141), [drain and reactivate a worker](../tests/e2e/platform-operations.spec.ts#L252), [recover a tenant suspension conflict](../tests/e2e/platform-operations.spec.ts#L828) |

Storybook exercises inbox replies and group messages through a generic synthetic operator in `synthetic inbox operators complete browser journeys` and `synthetic groups operators complete browser journeys`. The signed-in platform checks run in the platform operator CI job. [Storybook spec](../tests/visual/inbox-synthetic.spec.ts#L10) · [CI jobs](../DELIVERY.md#checks)

## Group invite links

The group ID in `/api/groups/{id}/invite-link` is the WasalX ID. All three routes require a tenant administrator or owner. WasalX resolves the provider and connection from the group in that tenant.

| Request | Outcome |
| --- | --- |
| `GET /api/groups/{id}/invite-link/capability` | `{supported, eligible}`. Show the actions when both are true. A registered adapter checks the connection before reporting eligibility. |
| `GET /api/groups/{id}/invite-link` | `200 {inviteLink}` retrieves the current link. Meta generates the first link when the group is created. There is no separate empty-link response for a Meta group. |
| `POST /api/groups/{id}/invite-link/reset` | Use the portal JSON and CSRF headers and an `Idempotency-Key`. `200 {inviteLink, actionId, duplicate}` confirms rotation. Replaying a successful key returns the current link without rotating again. |

Both API surfaces check eligibility before returning a bearer, including a successful reset replay. Reset receipts use the bound group identity, so changing the UUID letter case keeps the same receipt. `403` denies the role, `404` means the group is outside the current tenant or missing, and `409` can indicate unsupported capability, an unmet prerequisite, or a reset conflict. A reset with an unconfirmed outcome returns an error. Keep the same key when reconciling it and use a fresh read to check the current link. Meta invalidates prior links on confirmed rotation. Treat earlier links as unverified after an uncertain reset. Keep URLs in transient UI state and out of logs, storage and evidence.

The [signed portal integration test](../tests/multitenant-e2e.test.mjs) uses a disposable provider stub. [Meta Groups API reference](https://developers.facebook.com/documentation/business-messaging/whatsapp/groups/reference#get-and-reset-group-invite-link)
