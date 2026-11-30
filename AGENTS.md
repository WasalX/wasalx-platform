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
  - works for many organisations: tenants are isolated by row-level security and tenant-bound keys, and nothing is built for one client only;
  - is provider-neutral: routing, rules, flows, handoff, privacy and audit behave the same on every WhatsApp provider and help desk;
  - is configured, not coded: business behaviour lives in versioned, validated configuration each tenant manages;
  - treats Arabic and English, right-to-left included, as first-class;
  - brings privacy and audit by design: retention, deletion, export and redacted audit for each record it adds;
  - scales out: stateless services, idempotent jobs and paginated lists.
- **Current goal:** qualify the first-client alpha with simulated-provider operator journeys on the shared test environment. Live providers, the first client in production and many organisations follow as later milestones.

## Architecture and single sources

- Service topology: [compose.yaml](compose.yaml); full profile: [compose.full.yaml](compose.full.yaml); smoke overrides: [compose.smoke.yaml](compose.smoke.yaml).
- Image catalog: [product-images.json](scripts/release/product-images.json); installer stages: [installer-stages.mjs](scripts/release/installer-stages.mjs); release acceptance: [docs/release.md](docs/release.md).
- Tenant schema and RLS: [control API migrations](services/control-api/migrations/). UI tokens: [tokens.css](app/design-system/tokens.css).

## Commands

`corepack enable`, `pnpm install --frozen-lockfile`, then `pnpm run lint`, `pnpm run typecheck`, `pnpm test` and `pnpm run build`. Local stacks, focused tests, database, browser and Zammad harness runs: [docs/development.md](docs/development.md). Full release checks run in CI ([Checks](DELIVERY.md#checks)).

Driving the running app: [docs/verification.md](docs/verification.md).

## Coding rules

- If these instructions disagree with code or configuration, the code wins and this file is fixed in the same PR.
- One reviewable PR per change, naming its issue, with scope, checks and evidence tied to its head. Keep unrelated changes, secrets, generated artifacts and test evidence out of source commits. Search for something to reuse before adding a module, table, configuration key, workflow or dependency, and say what you searched.
- Read environment, host and tenant values from configuration. Store business configuration as schema-validated rows, versioned, changed through optimistic concurrency and immutable after activation; reject invalid rows and name the rejected row.
- Fail closed at tenant, identity, authorization, secret and external-action boundaries. Deny by default on the server and test each role. Validate inputs against their schemas at every trust boundary. Preserve tenant-bound foreign keys, RLS, idempotency, durable leases and redacted audit evidence.
- Instants are stored and compared in UTC and shown in the user's time zone. Jobs, webhooks and message handlers are idempotent; outbound calls have timeouts and bounded retries with backoff. Lists that can grow are paginated.
- Log runtime warnings with `recordStructuredLog` from `@wasalx/observability`, with a request or trace ID; identify people and records by ID only.
- Extend Zammad only through package-owned code and verified extension points, never by patching core; upgrades need compatibility coverage.
- UI work uses the design tokens and Impeccable, meets WCAG 2.2 AA, takes English and Arabic text from translation files, checks RTL, and verifies affected operator journeys in a real browser.
- Trace affected journeys across UI, API, database, workers and integrations, and say whether evidence is simulated, live-provider or deployed. Each behaviour change has a test that fails without it, with a controlled clock and no sleeps. Docs change in the same PR.

## Critical paths

Critical changes get one independent full-diff review at the exact head; tests verify the fixes. The classes map to paths in [.github/critical-paths.json](.github/critical-paths.json), and the procedure is in [DELIVERY.md](DELIVERY.md#branching-and-merging). An unlisted change in a class still needs review. Classes: production; secrets and credentials (including the secret sidecar and token helpers); real people's or customer data (migrations, retention and deletion, audit, backups, sign-in and permissions, and personal data an API, export or outbound message carries; the server is the exposure boundary); making anything public; hosts, networks and firewalls; repo settings, branch protection and release gates (including CI and release scripts, the privacy deny check, deleting, skipping or weakening a test, and every `package.json` change). WasalX records no safety-critical domain rules. Everything else gets no review: its author merges on green required CI.

## Data safety

- Migrations are additive and compatible, tested for existing-data upgrade, tenant isolation, failure recovery and rollback; destructive changes use expand/contract, and applied migrations are never edited.
- Before changing persistent data, confirm its tenancy and recovery path and verify a restorable backup. Destructive operations on real data need the owner's approval. Tests use synthetic fixtures and disposable infrastructure.
- Personal data held: staff identity and sessions, customer contacts, messages and media references, privacy records, WhatsApp data-deletion receipts, help-desk and identity-provider data, object storage and backups, data sent to outside processors, and logs. Resolved cases, media and group history are kept 1 to 3,650 days (default 90) per tenant; exports expire within 168 hours. Where each lives, how long it is kept and how it is deleted: [docs/personal-data.md](docs/personal-data.md).

## Privacy

Keep personal names, private hosts and paths, addresses, credentials, secrets and real customer or staff data out of commits, issues, PRs and CI output. Run the [pre-push privacy check](DELIVERY.md#privacy-checks).

## Release and deploy

Follow [DELIVERY.md](DELIVERY.md). Bind each result to the exact commit and, for deployments, the admitted image digests.
