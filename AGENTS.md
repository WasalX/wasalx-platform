# WasalX agent instructions

## Project facts

- Repos: [WasalX/wasalx-platform](https://github.com/WasalX/wasalx-platform) (trunk `main`) and [WasalX/wasalx-zammad-addon](https://github.com/WasalX/wasalx-zammad-addon). The private [project board](https://github.com/orgs/WasalX/projects/1) holds the Project brief.
- Environments: `dev`, `stg` and `prod` ([use and data rules](DELIVERY.md#environments)). Release plan: the [repo milestones](https://github.com/WasalX/wasalx-platform/milestones).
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

`corepack enable` and `pnpm install --frozen-lockfile`. Run `pnpm run lint`, `pnpm run typecheck`, `pnpm run format:check <paths>`, `pnpm test` and `pnpm run build`. After building prerequisites, use `node --test tests/<file>.test.mjs` for one test file. See [development](docs/development.md) for setup and harnesses and [DELIVERY.md](DELIVERY.md#checks) for CI.

Driving the running app: [docs/verification.md](docs/verification.md).

## Hard limits

1. Tenant data stays isolated. For cross-tenant needs, use shared non-tenant tables or a platform-scoped API. Check RLS and isolation with `pnpm run test:postgres`.
2. Keep Zammad core untouched. Use package-owned code at verified extension points to protect upgrades. Check the [Zammad compatibility workflow](.github/workflows/zammad-compatibility.yml).
3. Keep personal names, private hosts and paths, credentials, secrets, and real customer or staff data out of public Git history. Use synthetic fixtures and config. Run the private pre-push check and the [privacy workflow](.github/workflows/privacy.yml).
4. Preserve applied migrations. Add migrations and use expand/contract for destructive changes. CI guards applied migrations.
5. Critical changes require one independent exact-head review. Test each fix. The same reviewer re-checks a corrective push and posts a new verdict. `ci-gate` enforces the verdict.
6. Never skip, retry or weaken tests to get green. Use a controlled clock and no sleeps. Show the regression failing before the fix and passing after, then verify on `main`. Check Playwright `retries: 0`, quarantine expiry and the CI guard.

## Coding rules

- If these instructions disagree with code or configuration, the code wins and this file is fixed in the same PR.
- One reviewable PR per change, naming its issue, with scope, checks and evidence tied to its head. Keep unrelated changes, secrets, generated artifacts and test evidence out of source commits. Search for something to reuse before adding a module, table, configuration key, workflow or dependency, and say what you searched.
- Read environment, host and tenant values from configuration. Store business configuration as schema-validated rows, versioned, changed through optimistic concurrency and immutable after activation; reject invalid rows and name the rejected row.
- Fail closed at tenant, identity, authorization, secret and external-action boundaries. Deny by default on the server and test each role. Validate inputs against their schemas at every trust boundary. Preserve idempotency, durable leases and redacted audit evidence.
- Instants are stored and compared in UTC and shown in the user's time zone. Jobs, webhooks and message handlers are idempotent; outbound calls have timeouts and bounded retries with backoff. Lists that can grow are paginated.
- Runtime warnings carry a request or trace ID and identify people and records by ID only.
- UI work uses Impeccable, checks RTL, and verifies affected operator journeys in a real browser.
- Trace affected journeys across UI, API, database, workers and integrations, and say whether evidence is simulated, live-provider or deployed. Docs change in the same PR.
- In Playwright, string `toHaveURL` matches exactly. For patterns, use a regex or `page.waitForURL(glob)`. Run admin writes to tenant tables in a transaction after `SELECT set_config('app.tenant_id', $1, true)`. Inside `page.evaluate`, use `appendChild`.

## Critical paths

[.github/critical-paths.json](.github/critical-paths.json) maps the critical classes to WasalX paths (every `package.json` change included); the review procedure is in [DELIVERY.md](DELIVERY.md#branching-and-merging). Classes: production; secrets and credentials; real people's or customer data (the server is the exposure boundary); making anything public; hosts, networks and firewalls; repo settings and release gates. An unlisted change in a class still needs review. WasalX records no safety-critical domain rules. Everything else merges on green required CI with no review.

## Data safety

- Migrations are additive and compatible, tested for existing-data upgrade, tenant isolation, failure recovery and rollback (see hard limit 4).
- Before changing persistent data, confirm its tenancy and recovery path and verify a restorable backup. Destructive operations on real data need the owner's approval. Tests use synthetic fixtures and disposable infrastructure.
- Personal data held: staff identity and sessions, customer contacts, messages and media references, privacy records, WhatsApp data-deletion receipts, help-desk and identity-provider data, object storage and backups, data sent to outside processors, and logs. Resolved cases, media and group history are kept 1 to 3,650 days (default 90) per tenant; exports expire within 168 hours. Where each lives, how long it is kept and how it is deleted: [docs/personal-data.md](docs/personal-data.md).

## Privacy

Hard limit 3; the checks are in [DELIVERY.md](DELIVERY.md#privacy-checks).

## Release and deploy

Follow [DELIVERY.md](DELIVERY.md). Bind each result to the exact commit and, for deployments, the admitted image digests.
