# WasalX agent instructions

## Project facts

- Repository [WasalX/wasalx-platform](https://github.com/WasalX/wasalx-platform). The main branch is `main`.
- The private [project board](https://github.com/orgs/WasalX/projects/1) has the pinned **Project brief**.
- The GitHub environments are `dev`, `stg`, and `prod`. See [environment use and data rules](DELIVERY.md#environments).
- Milestones: v0.1.0 (current) and v0.2.0 (next), then rough later milestones out to the vision horizon. Goals, dates and scope are on the [repo milestones](https://github.com/WasalX/wasalx-platform/milestones).
- Lead threads are WasalX Master, WasalX Delivery, WasalX QA, and WasalX Design.
- UI project: yes
- Other repos: WasalX/wasalx-zammad-addon
- [Delivery rules](DELIVERY.md) define how changes ship.
- **Links** — [DELIVERY.md](DELIVERY.md) and [DESIGN.md](DESIGN.md). The project follows the portfolio engineering standard and delivery-orchestration skill, both private. Contributor rules are in this file, [DELIVERY.md](DELIVERY.md) and [SECURITY.md](SECURITY.md).
- The owner decides only money (any paid service), access only the owner can grant, production deployments, destructive operations on real data, making private things public, and closing a project. Project leads decide everything else within their scopes.

## Product, vision and current goal

- **Product:** WasalX helps support teams handle WhatsApp conversations in tenant workspaces, with routing, automation, and Zammad case handoff.
- **Vision (one to three years):** WasalX is the platform organisations run their WhatsApp customer support on. Every conversation is routed, automated and handed to a help desk, on any supported provider, for many organisations on one installation.
- **Built for the long run.** Every feature follows these:
  - It works for many organisations. Each tenant is isolated by row-level security and tenant-bound keys, and nothing is built for one client only.
  - It is provider-neutral. Routing, rules, flows, handoff, privacy and audit behave the same on every WhatsApp provider and help desk.
  - It is configured, not coded. Business behaviour lives in versioned, validated configuration that each tenant manages.
  - Arabic and English, right-to-left included, are first-class.
  - Privacy and audit come by design. Each record a feature adds has retention, deletion, export and redacted audit.
  - It scales out. Services are stateless, jobs are idempotent and lists are paginated, so load grows by adding workers.
- **Current goal:** qualify the first-client alpha with simulated-provider operator journeys on the shared test environment (v0.1.0), then automatic, fast delivery with the first staging environment (v0.2.0). Live-provider qualification, the first client in production and many organisations follow as later [milestones](https://github.com/WasalX/wasalx-platform/milestones), each naming the vision step it advances.

## Commands

- Set up with a supported Node.js version and the pnpm version pinned in [package.json](package.json). Run `corepack enable` and `pnpm install --frozen-lockfile`.
- Use `pnpm run docker:up` for the fixture-backed local stack. Supply the required development values from [.env.example](.env.example) in a local environment. The stack includes PostgreSQL, Redis, the secret sidecar, the control API, and workers. Use `pnpm run docker:down` to stop it.
- Use `pnpm run dev` to run the portal from source with the dependencies needed by the journey. The full Compose profile adds Keycloak, object storage, provider adapters, and Zammad. Start it with `docker compose -f compose.yaml -f compose.full.yaml --profile full up --build`. Use disposable data and supply the values required by that profile.
- Build the portal with `pnpm run build` and the services with `pnpm run build:services`.
- For affected checks, use `pnpm run lint`, `pnpm run typecheck`, and the relevant test runner. For a focused Node test, use `node --test path/to/test-file.mjs` after building its prerequisites.
- On Windows, put `jq` on your PATH. In Git Bash, run `jq --version` before running `node --test tests/hosted-ci.test.mjs` from the same shell.
- Run `pnpm run format <paths>` to format JavaScript, TypeScript, or CSS and `pnpm run format:check <paths>` to check formatting. See [source checks](DELIVERY.md#source-checks) for the other languages.
- Run the root suite with `pnpm test`. Unit tests require a Ruby toolchain for the add-on. Database integration uses `pnpm run test:postgres` with disposable PostgreSQL and both admin and application database URLs. Browser integration uses `pnpm run test:e2e` with Playwright Chromium and its fixture services. Run the full release checks through CI. See [Checks](DELIVERY.md#checks).
- Run the mounted Zammad sidebar harness separately from the root suite. Use the Node.js version pinned in the [compatibility workflow](.github/workflows/zammad-compatibility.yml). From the repository root, run `pnpm run zammad:fetch`, `pnpm --dir .zammad-addon/tests/zammad-sidebar-component install --frozen-lockfile`, then `node --test tests/zammad-sidebar-component-harness.test.mjs`.

## Architecture and single sources

- Fixture-backed portal, control API, worker, and service topology — [compose.yaml](compose.yaml).
- Production-like local topology and the full profile — [compose.full.yaml](compose.full.yaml).
- Local smoke overrides — [compose.smoke.yaml](compose.smoke.yaml).
- Published image catalog and build inputs — [scripts/release/product-images.json](scripts/release/product-images.json).
- Installer stages and admission — [scripts/release/installer-stages.mjs](scripts/release/installer-stages.mjs).
- Tenant database schema and RLS evolution — [control API migrations](services/control-api/migrations/).
- UI design tokens — [app/design-system/tokens.css](app/design-system/tokens.css).
- Release acceptance — [docs/release.md](docs/release.md).

## Coding rules and definition of done

- Keep each PR independently reviewable. Name its issue when one exists and describe the scope, checks, and evidence tied to its head.
- Search for something to reuse before adding a module, file, table, configuration key, workflow, or dependency. Say what you searched in the PR.
- Read environment, host, and tenant values from configuration.
- Reuse the existing shared boundary. Keep routing, rules, flows, handoff, privacy, and audit provider-neutral. Keep tenant configuration versioned and immutable after activation.
- Store business configuration as schema-validated rows. Reject invalid rows and identify the rejected row in the error.
- Fail closed at tenant, identity, authorization, secret, and external-action boundaries. Preserve tenant-bound foreign keys, PostgreSQL row-level security, idempotency, durable leases, and redacted audit evidence.
- Deny access by default on the server and test authorization for each role.
- Validate inputs against their schemas at every trust boundary.
- Store and compare instants in UTC. Convert to the user's time zone for display.
- Make jobs, webhooks, and message handlers idempotent. Set timeouts and bounded retries with backoff for outbound calls.
- Use `recordStructuredLog` from `@wasalx/observability` for runtime warnings and include a request or trace ID. Identify people and records by ID only.
- Paginate lists that can grow.
- Extend Zammad through package-owned code and verified extension points. Never patch Zammad core. Require compatibility coverage for upgrades.
- Use the design tokens and Impeccable for UI work. Meet WCAG 2.2 AA, source English and Arabic text from translation files, and check RTL layout. Verify affected operator journeys in a real browser.
- Trace affected journeys across the UI, API, database, workers, and integrations. Distinguish simulated, live-provider, and deployed evidence.
- Include a test that fails without each behavior change. Use a controlled clock and avoid sleeps.
- Update affected documentation in the same PR as the change.
- Follow the [branch and merge rules](DELIVERY.md#branching-and-merging) and the [security policy](SECURITY.md).

## Critical paths

Critical changes get one independent full-diff review at the exact head. Tests verify fixes for findings. See the [review procedure](DELIVERY.md#branching-and-merging) and the [CI-enforced path list](.github/critical-paths.json). An unlisted change still requires review if it falls in a critical class.

- **Production** covers production configuration, deploys, and production data.
- **Secrets and credentials** includes how secrets are stored, read, scoped, or rotated, including the secret sidecar and token helpers.
- **Real people's or customer data** includes migrations, deletion and retention, audit logs and history, backups and restore, sign-in and permissions, and personal data an API response, export, or outbound message carries. The server is the exposure boundary for personal data. Displaying fields an API already returns does not by itself require review.
- **Making anything public** covers publishing artifacts or project material and the checks that prevent accidental publication.
- **Hosts, networks, and firewalls** includes host, network, and access-control configuration.
- **Repo settings, branch protection, and release gates** includes rulesets, required checks, CI and release scripts, the privacy deny check, source-gate settings, and deleting, skipping, or weakening a test. Every change to `package.json` needs a verdict because it contains source-gate settings.

WasalX records no safety-critical domain rules.

Everything else, such as features, fixes, docs, `DESIGN.md`, UI, added or changed tests, lockfile-only dependency updates, and refactors, gets no review. The thread that made the change opens its own PR and merges it once required CI is green.

## Data safety

- Use additive, compatible migrations and test existing-data upgrades, tenant isolation, failure recovery, and rollback. Use expand/contract for destructive changes and never edit applied migrations.
- Before changing persistent data, confirm the affected tenancy and recovery path. Verify a restorable backup before replacing state.
- Obtain owner approval for destructive operations on real data. Use synthetic fixtures and disposable infrastructure for tests.

### Personal data

- **Staff identity** — Users, memberships, invitations, operator requests, and audit actor IDs in the control database. Redis stores staff sessions for the workspace and platform portals until logout or expiry.
- **Customer contacts** — WhatsApp participant IDs and phone numbers, group participants, coexistence contacts, and WhatsApp marketing preferences in the control database. Marketing preferences stay until tenant or applicable contact deletion so later template delivery can honor stops.
- **Messages and media references** — Normalized messages, raw webhooks in the event inbox, delivery outbox payloads, media references, bot conversations, and group history in the control database.
- **Privacy records and email routing** — Privacy requests, holds, export records, and email-routing applications in the control database.
- **WhatsApp data-deletion callback receipts** — The control database stores receipts with a hashed subject identifier. Public status expires after the number of days set by `META_DELETION_RECEIPT_RETENTION_DAYS` (required, 1 to 365 days). After status expiry, cleanup removes the subject and review-evidence digests from refused receipts and purges those receipts after the replay window. Unresolved receipts stay available for review. Held receipts keep their subject digest for as long as they remain held, even after public status expires.
- **Help desk and identity provider** — Help-desk tickets, articles, attachments, and customer and agent contact data in help-desk storage. Staff accounts and credentials in the identity provider's database.
- **Object storage and backups** — Media and privacy exports in object storage. Backups can contain copies of database and help-desk data.
- **Outside processors** — The email provider receives invitee email addresses. WhatsApp providers receive recipients and message content.
- **Logs** — Structured application logs identify people and records by ID and redact sensitive fields by key. Free-text redaction truncates at token boundaries and scans only the retained prefix.

Tenant retention settings keep resolved cases and media for 1 to 3,650 days, with a default of 90 days. Group history uses its own setting with the same range and default. Unmatched webhook diagnostics are eligible for purge within 24 hours, subject to legal holds. Privacy exports expire within 168 hours.

Privacy deletion and export requests stay within the tenant and can target the tenant, a ticket, a reference, a participant, or a help-desk user. Active legal holds block applicable deletions. The WhatsApp provider's data-deletion callback also accepts requests.

## Privacy

Keep personal names, private hosts and paths, addresses, credentials, secrets, and real customer or staff data out of commits, issues, PRs, and CI output. Follow the [pre-push privacy check](DELIVERY.md#privacy-checks).

## Release and deploy

Follow [DELIVERY.md](DELIVERY.md) for qualification, approvals, digest promotion, deploys, and rollback. Bind each result to the exact commit and, for deployments, the admitted image digests.
