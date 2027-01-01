# Security policy

We support `main` and, once published, the latest release.

To report a vulnerability, open the repository's **Security** (or **Security and quality**) tab and select **Report a vulnerability**. Keep vulnerability reports out of public issues.

## Mailbox authorization attempts

The [attempt store](services/control-api/src/mailbox-oauth-attempts.ts) expects a fresh, authorized help-desk read and server-side provider configuration on both legs. Bind the native mailbox and team IDs, the mailbox configuration version, the instance and the applied membership revision. Never supply this snapshot from browser parameters. The caller must check ownership again before saving a grant.

Provision a separate random 32-byte key per tenant as unpadded base64url in the secret manager's `hmacKey` field at `secret://tenants/{tenantId}/mailbox-oauth/attempts`. The store derives a distinct authenticated encryption key for each attempt. Missing or rotated keys invalidate pending authorizations. Start a fresh authorization after rotation.

## Security boundaries and controls

- **Infrastructure-enforced isolation:** Never place production credentials, production database access, or real customer data on developer workstations or agent machines. Enforce isolation via OS, network, IAM, PostgreSQL RLS, and GitHub Environment boundaries rather than prompt instructions.
- **Native GitHub protections:** Rely on Branch Rulesets, Secret Scanning, Push Protection, GitHub Environments (with required reviewers for `prod`), CodeQL, and grouped weekly Dependabot updates rather than custom governance scripts.
- **Workflow and dependency hygiene:** Keep top-level GitHub Actions permissions read-only (`contents: read` or `{}`), grant write permissions per job only, pin Actions by full commit SHA, never run `pull_request_target` on untrusted code, commit lockfiles, and use locked installs (`--frozen-lockfile`).
- **Secrets and public/private boundaries:** Prefer OIDC keyless federation over static deploy secrets and scope remaining deploy secrets to their GitHub Environment. Keep this repository strictly synthetic (no secrets, real customer/staff PII, or internal hosts/IPs).
- **Exposure response:** On any credential leak, revoke and rotate immediately (and purge edited GitHub comment/body revisions if exposed there). Escalate real-data exposures to the owner immediately; never rewrite public git history without explicit owner approval.

## Staff membership and sign-in

The final active membership loss queues a Keycloak disable and session logout. A membership reactivation or accepted invitation queues reconciliation under the same identity lock. The [Keycloak extension](infra/docker/full/keycloak/mail-fence/MembershipFactory.java) accepts only the staff realm’s account provisioner with user management permission. It checks a user-bound disable receipt under a row lock and rejects stale revisions. A separate [administrator update](infra/docker/full/keycloak/mail-fence/MembershipOverrideFactory.java) to the enabled flag invalidates the receipt, even if the account was already disabled.

Upgrade the foundation Keycloak image before the control API. Older images can disable and revoke sessions but cannot establish ownership. Legacy or unverified disables stay in place for administrator review. The reconciliation log records the internal user ID, outcome and attempt count. Keep the job authority and Keycloak receipt out of logs.

## Mailbox OAuth grants

[Mailbox OAuth](services/control-api/src/mailbox-oauth.ts) is a server-only authorization contract for native IMAP and SMTP XOAUTH2. It has no public route or persistent store. Callers must authorize the current actor and load the tenant, mailbox, registered HTTPS redirect, client and trusted directory/account binding on both legs. Use a separate callback per provider. Never derive the binding from callback parameters, a login hint or an email address.

- [Google Workspace](https://developers.google.com/identity/openid-connect/openid-connect) requires the expected `hd`, immutable `sub` and verified mailbox address. [Gmail XOAUTH2](https://developers.google.com/workspace/gmail/imap/xoauth2-protocol) requires the full mail scope.
- [Microsoft 365](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference) requires a tenant-specific v2 issuer, matching `tid` and immutable `oid`, plus the mailbox email claim. Missing email fails closed. [Exchange delegated access](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth) requires IMAP and SMTP permissions and offline access.

Google ID tokens must have an issuer of `https://accounts.google.com` or `accounts.google.com` and be at most five minutes old. Entra ID tokens may be up to ten minutes old to allow for backdated `iat` timestamps. Both providers require strict expiry, not-before and future issuance checks.

For refresh, the broker must hold a cross-replica mailbox lock from grant lookup through commit. Load the verified grant's original binding from trusted storage. Recheck ownership, binding, active grant ID and generation atomically before replacing credentials or requiring reauthorization. Advance the generation in either case. Never replay an ambiguous exchange. [Google](https://developers.google.com/identity/protocols/oauth2/web-server#offline) and [Microsoft](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#refresh-the-access-token) may omit a replacement token. Retain the existing token only on omission and replace it on rotation. A refresh never establishes a new identity.

Persist only the state digest alongside its five-minute server record. Protect the PKCE verifier as a secret and atomically consume the scoped record once, including on denial. Recheck ownership and permissions when storing the grant. Keep tokens in scoped secret storage. Exclude callback query strings, provider responses, account details and state records from logs and browser responses. Only the provider redirect and a fixed outcome may leave this contract.
