# WasalX agent instructions

## Project facts

- Repos: [WasalX/wasalx-platform](https://github.com/WasalX/wasalx-platform) (trunk `main`) and [WasalX/wasalx-zammad-addon](https://github.com/WasalX/wasalx-zammad-addon). The private [project board](https://github.com/orgs/WasalX/projects/1) holds the Project brief.
- `dev` is in service. `stg` and `prod` are not in service yet. Stable releases require owner approval. [Environment rules](DELIVERY.md#environments) · [Release rules](DELIVERY.md#releases) · [Release milestones](https://github.com/WasalX/wasalx-platform/milestones)
- Lead threads: WasalX Master, WasalX Delivery, WasalX QA and WasalX Design. UI project: yes.
- Links: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md) and [SECURITY.md](SECURITY.md). The project follows the private portfolio engineering standard and delivery-orchestration skill.
- Only the owner decides money (any paid service), access only the owner can grant, production deployments, destructive operations on real data, making private things public, and closing the project. Leads decide the rest within their scopes.

## Product, vision and current goal

- **Product:** WasalX helps support teams handle WhatsApp conversations in tenant workspaces, with routing, automation and Zammad case handoff.
- **Vision (one to three years):** the platform organisations run their WhatsApp customer support on: every conversation routed, automated and handed to a help desk, on any supported provider, for many organisations on one installation.
- **Built for the long run.** Every feature:
  - works for many organisations (hard limit 1), and nothing is built for one client only;
  - is provider-neutral: routing, rules, flows, handoff, privacy and audit behave the same on every WhatsApp provider and help desk;
  - is configured, not coded: business behaviour lives in versioned, validated configuration each tenant manages;
  - treats Arabic and English, right-to-left included, as first-class;
  - brings privacy and audit by design: retention, deletion, export and redacted audit for each record it adds;
  - scales out: stateless services, idempotent jobs and paginated lists.
- **Current goal:** qualify the first-client alpha with simulated-provider operator journeys on the shared test environment. Live providers, the first client in production and many organisations follow as later milestones.

## Architecture and single sources

- The control database holds every tenant's product data under PostgreSQL row-level security and tenant-bound foreign keys; its schema evolves only through the [control API migrations](services/control-api/migrations/). Help-desk data lives in Zammad, staff accounts in the identity provider, media and exports in object storage.
- Provider adapters translate each WhatsApp transport into the neutral core; routing, rules, flows, handoff, privacy and audit live once in the core.
- Zammad is the case system, extended only by the add-on package.
- Single sources: critical paths in [.github/critical-paths.json](.github/critical-paths.json), published images in [product-images.json](scripts/release/product-images.json), UI tokens in [tokens.css](app/design-system/tokens.css), release acceptance in [docs/release.md](docs/release.md).

## Commands

See the [development commands](docs/development.md) for setup, checks, builds, and running the app.

## Hard limits

1. Tenant data stays isolated. For cross-tenant needs, use shared non-tenant tables or a platform-scoped API. Check RLS and isolation with `pnpm run test:postgres`.
2. Keep Zammad core untouched. Use package-owned code at verified extension points to protect upgrades. Check the [Zammad compatibility workflow](.github/workflows/zammad-compatibility.yml).
3. Keep personal names, private hosts and paths, credentials, secrets, and real customer or staff data out of public Git history. Use synthetic fixtures and config. Run the private pre-push check and the [privacy workflow](.github/workflows/privacy.yml).
4. Preserve applied migrations. Add migrations and use expand/contract for destructive changes. CI guards applied migrations.
5. Require one review for critical changes, none for any other change. The independent reviewer checks the full diff at the exact head and returns every finding at once. Fix every finding and its whole class, and test each fix before pushing again. The same reviewer posts a new verdict on re-check, `NO_GO` if any listed finding remains open. `ci-gate` enforces the verdict.
6. Never skip, retry or weaken tests to get green. Use a controlled clock and no sleeps. Show the regression failing before the fix and passing after, then verify on `main`. Keep [`test-quarantine.json`](scripts/test-quarantine.json) empty and check Playwright `retries: 0` and the CI guard.

## Coding rules

- If these instructions disagree with code or configuration, the code wins and this file is fixed in the same PR.
- One reviewable PR per change. Use an imperative title of at most 70 characters, without status tags or dates. Start the body with `Closes #n`, `Refs #n` or `No issue: <reason>`, then `What:`, `Why:`, `Test:` and `Changelog:` (one user line or `none`). Exclude unrelated changes, secrets, generated artifacts and test evidence from commits. Search for reuse before adding modules, tables, config keys, workflows or dependencies, and report the search.
- Use configured environment, host and tenant values. Version business config rows, validate them against schemas, name rejected rows, use optimistic concurrency and keep activated rows immutable.
- Fail closed at tenant, identity, authorization, secret and external-action boundaries. Deny by default on the server and test each role. Validate trust-boundary inputs against schemas. Keep durable leases and redacted audit evidence.
- Store and compare instants in UTC. Display time in the user's zone. Make jobs, webhooks and handlers idempotent. Set outbound timeouts and bound retries with backoff.
- Include a request or trace ID in runtime warnings. Identify people and records by ID only.
- UI work loads Impeccable and applicable UI/frontend skills, checks RTL, and verifies affected operator journeys in a real browser ([verification guide](docs/verification.md)).
- Trace affected journeys across UI, API, database, workers and integrations, and say whether evidence is simulated, live-provider or deployed. Docs change in the same PR.
- Run admin writes to tenant tables in a transaction after `SELECT set_config('app.tenant_id', $1, true)`.

## Critical paths

[.github/critical-paths.json](.github/critical-paths.json) maps critical classes, including every `package.json` change. Classes cover production and its hosts and VMs, secrets and credentials, real people's or customer data and hosts holding it (the server is the exposure boundary), making anything public, network or access rules opening outside access, and repo settings and release gates, including removing, skipping or weakening tests. Unlisted changes in these classes need review. WasalX has no safety-critical domain rules. Other changes merge on green required CI, with a ready rollback for DEV, CI and test host changes. See [DELIVERY.md](DELIVERY.md#branching-and-merging).

## Data safety

- Migrations are additive and compatible, tested for existing-data upgrade, tenant isolation, failure recovery and rollback.
- Before changing persistent data, confirm its tenancy and recovery path and verify a restorable backup. Tests use disposable infrastructure.
- Personal data, where it lives, how long it is kept and how it is deleted: [docs/personal-data.md](docs/personal-data.md).

## Privacy

Hard limit 3; the checks are in [DELIVERY.md](DELIVERY.md#privacy-checks).

## Release and deploy

Follow [DELIVERY.md](DELIVERY.md). Bind each result to the exact commit and, for deployments, the admitted image digests.
