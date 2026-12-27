# Security policy

We support `main` and, once published, the latest release.

To report a vulnerability, open the repository's **Security** (or **Security and quality**) tab and select **Report a vulnerability**. Keep vulnerability reports out of public issues.

## Security boundaries and controls

- **Infrastructure-enforced isolation:** Never place production credentials, production database access, or real customer data on developer workstations or agent machines. Enforce isolation via OS, network, IAM, PostgreSQL RLS, and GitHub Environment boundaries rather than prompt instructions.
- **Native GitHub protections:** Rely on Branch Rulesets, Secret Scanning, Push Protection, GitHub Environments (with required reviewers for `prod`), CodeQL, and grouped weekly Dependabot updates rather than custom governance scripts.
- **Workflow and dependency hygiene:** Keep top-level GitHub Actions permissions read-only (`contents: read` or `{}`), grant write permissions per job only, pin Actions by full commit SHA, never run `pull_request_target` on untrusted code, commit lockfiles, and use locked installs (`--frozen-lockfile`).
- **Secrets and public/private boundaries:** Prefer OIDC keyless federation over static deploy secrets and scope remaining deploy secrets to their GitHub Environment. Keep this repository strictly synthetic (no secrets, real customer/staff PII, or internal hosts/IPs).
- **Exposure response:** On any credential leak, revoke and rotate immediately (and purge edited GitHub comment/body revisions if exposed there). Escalate real-data exposures to the owner immediately; never rewrite public git history without explicit owner approval.
