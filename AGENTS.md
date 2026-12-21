# WasalX agent instructions

## Project

- Repos: [WasalX/wasalx-platform](https://github.com/WasalX/wasalx-platform) (trunk `main`) and [WasalX/wasalx-zammad-addon](https://github.com/WasalX/wasalx-zammad-addon).
- Active environments: `ci` and `dev`. `stg` and `prod` are not in service yet; stable releases and production deploys require owner approval.
- Docs: [DELIVERY.md](DELIVERY.md), [DESIGN.md](DESIGN.md), [SECURITY.md](SECURITY.md), [docs/development.md](docs/development.md), [docs/verification.md](docs/verification.md), [docs/personal-data.md](docs/personal-data.md).
- Only the owner decides paid services, owner-only access, production deployments, release dates, destructive operations on real data, making private things public, and project closure.

## Product and design invariants

- **Product:** WasalX helps support teams manage WhatsApp conversations in tenant workspaces, with routing, automation, and Zammad case handoff.
- **Multi-tenant and provider-neutral:** Every feature works for many organisations on one installation; nothing is built for one client. Provider adapters translate WhatsApp transports into the neutral core where routing, rules, flows, handoff, privacy, and audit live once.
- **Configured, not coded:** Business behaviour lives in versioned, schema-validated per-tenant configuration with optimistic concurrency and immutable active rows.
- **Bilingual and RTL:** Arabic and English, including right-to-left layouts, are first-class.
- **Privacy, audit, and scale:** Include retention, deletion, export, and redacted audit for each added record; keep services stateless, jobs idempotent, and lists paginated.

## Architecture and single sources

- Control database: PostgreSQL with row-level security (RLS) and tenant-bound foreign keys; schema evolves only through [services/control-api/migrations/](services/control-api/migrations/).
- Help-desk data lives in Zammad (extended only through the add-on package), staff accounts in Keycloak, and media/exports in object storage.
- Single sources: published images in [scripts/release/product-images.json](scripts/release/product-images.json), UI tokens in [app/design-system/tokens.css](app/design-system/tokens.css), release acceptance in [docs/release.md](docs/release.md).

## Commands

See [docs/development.md](docs/development.md) for full setup and runner details. Common checks:

- `pnpm run check:changed` — run affected local Tier 1 checks via [scripts/ci-selection.mjs](scripts/ci-selection.mjs)
- `pnpm run lint` / `pnpm run typecheck` / `pnpm run build` / `pnpm run build:services`
- `pnpm run test:unit` / `pnpm run test:postgres` / `pnpm run test:e2e` / `pnpm test`

## Hard limits

1. **Tenant isolation:** Keep tenant data isolated under RLS. For cross-tenant needs, use shared non-tenant tables or a platform-scoped API. Run admin writes to tenant tables inside a transaction after `SELECT set_config('app.tenant_id', $1, true)`. Verify with `pnpm run test:postgres`.
2. **Zammad core untouched:** Extend Zammad only through package-owned code at verified extension points ([Zammad compatibility](.github/workflows/zammad-compatibility.yml)).
3. **No secrets or real data in Git:** Keep personal names, private hosts/paths, credentials, secrets, and real customer or staff data out of commits. Use synthetic fixtures and config.
4. **Additive migrations:** Never edit applied service migrations. Add new consecutively numbered migrations and use expand/contract for destructive changes; update [scripts/release/migration-reviewed.json](scripts/release/migration-reviewed.json).
5. **No weakened tests:** Never skip, quarantine, retry, or weaken tests to go green. Use controlled clocks without sleeps and keep Playwright `retries: 0`.

## Coding and delivery rules

- If these instructions disagree with code or configuration, the code wins and this file is fixed in the same PR.
- Open one reviewable PR per change using the [PR template](.github/pull_request_template.md) and squash-merge to `main` on green `ci-gate`. Keep generated artifacts and secrets out of commits.
- Search for existing helpers, modules, tables, and config keys before adding new ones.
- Fail closed at tenant, identity, authorization, secret, and external boundaries; deny by default on the server, validate inputs against schemas, keep durable leases, and redact audit logs.
- Store and compare timestamps in UTC (display in the user's time zone), bound outbound timeouts and retries with backoff, and include request or trace IDs in logs without personal data.
- Verify UI changes in both English and Arabic (RTL) in a real browser ([docs/verification.md](docs/verification.md)), and update affected docs in the same PR.
- Follow [DELIVERY.md](DELIVERY.md) for releases, environments, and deployments.

## Anti-Over-Engineering

- Never add custom agent hooks, git/gh publication wrappers, standing multi-lead schedules, or process-policing CI checks without an explicit owner request.
- No Prevention Decision Ladder: fix product bugs with product tests; never turn one-off LLM slips into permanent governance scripts or prompt bloat.
- Rely on native GitHub controls (branch rulesets, Secret Scanning, Push Protection, Environments) and OS/IAM environment isolation rather than custom Python guards.
- Use plain `git` and `gh` directly.
