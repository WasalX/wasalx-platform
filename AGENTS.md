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
2. **Zammad core untouched:** Extend Zammad only through package-owned code at verified extension points ([Zammad compatibility](.github/workflows/ci.yml)).
3. **No secrets or real data in Git:** Keep personal names, private hosts/paths, credentials, secrets, and real customer or staff data out of commits. Use synthetic fixtures and config.
4. **Additive migrations:** Never edit applied service migrations. Add new consecutively numbered migrations and use expand/contract for destructive changes; update [scripts/release/migration-reviewed.json](scripts/release/migration-reviewed.json). New migrations should prefer collision-free UTC `YYYYMMDDHHMMSS_<slug>.sql` names with a per-migration review sidecar at `scripts/release/migration-reviews/<file>.json`; legacy `0xxx` names and the manifest remain supported during transition.
5. **No weakened tests:** Never skip, quarantine, retry, or weaken tests to go green. Use controlled clocks without sleeps and keep Playwright `retries: 0`.

## Coding and delivery rules

- If these instructions disagree with code or configuration, the code wins and this file is fixed in the same PR.
- Open one reviewable PR per change using the [PR template](.github/pull_request_template.md), keep WIP/lower-priority/side-feature PRs Draft, and squash-merge Ready PRs to `main` on green `ci-gate` (using native `allow_auto_merge` via `gh pr merge --auto --squash --match-head-commit` where enabled; never a `GITHUB_TOKEN` auto-merge bot). Keep generated artifacts and secrets out of commits.
- Non-critical PRs merge on green CI with zero review ceremony; require exactly one independent P0-only full-diff review (preferring a different provider) only for Class 1–6 critical changes (production config/deploys/data, secrets/credentials, real/customer data loss or exposure and un-E2E-covered safety rules, making anything public, prod/real-data hosts or external access rules, and repo/CI/release gates).
- Keep roadmaps, milestones, issues, decisions, and status on GitHub (never commit `ROADMAP.md`, TODO trackers, or status logs). Use standard `gh` flags (`--milestone`, `kind:*`, and `release:blocker` for stop-the-line P0s only) and built-in GitHub Project workflows — no S/M/L/XL PR labels, no Merge Queue, and no manual worker Project GraphQL calls.
- Search for existing helpers, modules, tables, and config keys before adding new ones; keep business behavior row/config-driven and fail closed at tenant, identity, authorization, secret, and external boundaries.
- Store and compare timestamps in UTC (display in the user's time zone), bound outbound timeouts and retries with backoff, and include request or trace IDs in logs without personal data.
- Keep operational UI visual-first with progressive disclosure (icons, compact status pills, numeric indicators, and details in hover/focus tooltips or touch popovers; no explanatory paragraphs or duplicate banners), verify UI changes in both English and Arabic (RTL) in a real browser ([docs/verification.md](docs/verification.md)), and update affected docs in the same PR.
- Apply the 3-layer upgrade hygiene rule for user-impacting changes (Layer 1: automatic self-healing/migration or fail-closed guards; Layer 2: targeted in-app actionable notices only for affected tenants/records; Layer 3: release notes / "What's New" as backup only).
- Follow [DELIVERY.md](DELIVERY.md) for continuous `dev -> stg -> prod` trains, build-once immutable digest promotion, environments, and deployments.

## Anti-Over-Engineering

- Never add custom agent hooks, git/gh publication wrappers, standing multi-lead schedules, size labels, or process-policing governance scripts without an explicit owner request.
- No Prevention Decision Ladder: fix product bugs with product tests; never turn one-off LLM slips into permanent governance scripts or prompt bloat.
- Rely on native GitHub controls (branch rulesets, Secret Scanning, Push Protection, Environments, CodeQL, Dependabot) and OS/IAM environment isolation rather than custom guards.
- Use plain `git` and `gh` directly.
