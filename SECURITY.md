# Security policy

We support `main` and, once published, the latest release.

To report a vulnerability, open the repository's **Security** (or **Security and quality**) tab and select **Report a vulnerability**. Keep vulnerability reports out of public issues.

## Mailbox authorization attempts

The [attempt store](services/control-api/src/mailbox-oauth-attempts.ts) expects a fresh, authorized help-desk read and server-side provider configuration on both legs. Bind the native mailbox and team IDs, the mailbox configuration version, the instance and the applied membership revision. Never supply this snapshot from browser parameters. The caller must check ownership again before saving a grant.

Provision a separate random 32-byte key per tenant as unpadded base64url in the secret manager's `hmacKey` field at `secret://tenants/{tenantId}/mailbox-oauth/attempts`. The store derives a distinct authenticated encryption key for each attempt. Missing or rotated keys invalidate pending authorizations. Start a fresh authorization after rotation.

## Staged messaging credentials

For each fresh database-issued reference, send a single write-authorized `POST /v1/store-staged` with `{reference, value, writeBefore}`. Use the database deadline in canonical UTC with milliseconds and a trailing `Z`. Keep clocks synchronized and leave a skew margin before cleanup can claim an interrupted write. The deadline limits writing only. Existing credentials remain readable until deleted.

Only `204` confirms storage. Treat an unknown route on an older sidecar, malformed input (`400`), expiry or contention (`409`), timeout, and uncertain results (`503`) as failures. Never retry through `/v1/store` or reuse the reference. Keep the durable cleanup receipt until `/v1/delete` confirms absence for every reference.

The development sidecar serializes deletes with encrypted file replacement and syncs the store directory before serving requests on every start. The Kubernetes sidecar creates only an empty hash-named slot, then publishes by a UID and resource-version conditional update. Deletion invalidates outstanding updates. Kubernetes has no deadline predicate on an already dispatched update, so late confirmations trigger conditional removal and unknown outcomes still require receipt-based cleanup. Empty slots belong to one metadata-only Secret. After an uncertain create, the sidecar drains concurrent reservations and deletes their owner for Kubernetes garbage collection. After restart or failed retirement, it replaces the owner before new reservations. Published credentials have no such owner.

## Security boundaries and controls

- **Infrastructure-enforced isolation:** Never place production credentials, production database access, or real customer data on developer workstations or agent machines. Enforce isolation via OS, network, IAM, PostgreSQL RLS, and GitHub Environment boundaries rather than prompt instructions.
- **Native GitHub protections:** Rely on Branch Rulesets, Secret Scanning, Push Protection, GitHub Environments (with required reviewers for `prod`), CodeQL, and grouped weekly Dependabot updates rather than custom governance scripts.
- **Workflow and dependency hygiene:** Keep top-level GitHub Actions permissions read-only (`contents: read` or `{}`), grant write permissions per job only, pin Actions by full commit SHA, never run `pull_request_target` on untrusted code, commit lockfiles, and use locked installs (`--frozen-lockfile`).
- **Secrets and public/private boundaries:** Prefer OIDC keyless federation over static deploy secrets and scope remaining deploy secrets to their GitHub Environment. Keep this repository strictly synthetic (no secrets, real customer/staff PII, or internal hosts/IPs).
- **Exposure response:** On any credential leak, revoke and rotate immediately (and purge edited GitHub comment/body revisions if exposed there). Escalate real-data exposures to the owner immediately; never rewrite public git history without explicit owner approval.

## Mailbox OAuth grants

[Mailbox OAuth](services/control-api/src/mailbox-oauth.ts) is a server-only authorization contract for native IMAP and SMTP XOAUTH2. It has no public route. Callers must authorize the current actor and load the tenant, mailbox, registered HTTPS redirect, client and trusted directory/account binding on both legs. Use a separate callback per provider. Never derive the binding from callback parameters, a login hint or an email address.

The [grant store](services/control-api/src/mailbox-oauth-grants.ts) uses a distinct random 32-byte key per tenant, supplied as unpadded base64url in the secret manager's `hmacKey` field at `secret://tenants/{tenantId}/mailbox-oauth/grants`. Key rotation requires fresh authorization. Configure a positive idle retention period in days. Bind each operation to the authorized native mailbox, instance, team, applied membership and provider configuration revision. Re-read the server target on every operation. Save and disconnect require recent MFA. Background refresh and access reads check the current authorizing membership and native projection without an operator session. A trusted caller must verify a fresh, single-use service assertion bound to the IMAP or SMTP request and reconstruct the authorized target. Pass that verification callback to `resolveAccess`. It only releases an unexpired access token and expiry for an exact match.

Create one store per refresh. Its database claim erases the encrypted pair before the provider call, and only the claimant can commit the next generation. After one minute, a pending claim rejects late commits and reports `reauthorization_required`. Recheck retention and claim expiry after the audit transaction commits, before releasing credentials. Never retry a lost response. Reconnect must supply the previous grant ID and generation. Disconnect deletes local credentials, including pending claims. Removing consent at the provider is a separate operation.

- [Google Workspace](https://developers.google.com/identity/openid-connect/openid-connect) requires the expected `hd`, immutable `sub` and verified mailbox address. [Gmail XOAUTH2](https://developers.google.com/workspace/gmail/imap/xoauth2-protocol) requires the full mail scope.
- [Microsoft 365](https://learn.microsoft.com/en-us/entra/identity-platform/id-token-claims-reference) requires a tenant-specific v2 issuer, matching `tid` and immutable `oid`, plus the mailbox email claim. Missing email fails closed. [Exchange delegated access](https://learn.microsoft.com/en-us/exchange/client-developer/legacy-protocols/how-to-authenticate-an-imap-pop-smtp-application-by-using-oauth) requires IMAP and SMTP permissions and offline access.

Google ID tokens must have an issuer of `https://accounts.google.com` or `accounts.google.com` and be at most five minutes old. Entra ID tokens may be up to ten minutes old to allow for backdated `iat` timestamps. Both providers require strict expiry, not-before and future issuance checks.

Dispatch authorization codes and refresh tokens at most once per exchange, including on HTTP 421. An ambiguous response must never save or revoke a grant. Only the signing-key GET may be retried.

For refresh, the broker must hold a cross-replica mailbox lock from grant lookup through commit. Load the verified grant's original binding from trusted storage. Recheck ownership, binding, active grant ID and generation atomically before replacing credentials or requiring reauthorization. Advance the generation in either case. Never replay an ambiguous exchange. [Google](https://developers.google.com/identity/protocols/oauth2/web-server#offline) and [Microsoft](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow#refresh-the-access-token) may omit a replacement token. Retain the existing token only on omission and replace it on rotation. A refresh never establishes a new identity.

Persist only the state digest alongside its five-minute server record. Protect the PKCE verifier as a secret and atomically consume the scoped record once, including on denial. Recheck ownership and permissions when storing the grant. Keep tokens in scoped secret storage. Exclude callback query strings, provider responses, account details and state records from logs and browser responses. Only the provider redirect and a fixed outcome may leave this contract.

### Mailbox OAuth enrollment

[MailboxOAuthEnrollment](services/control-api/src/mailbox-oauth-enrollment.ts) is an optional control API provider. Leave it unregistered until the Portal start and callback routes, protected attempt and grant stores, and native access broker are installed and verified together. Without it the workspace omits `oauth_providers` and denies OAuth creation. Password administration remains available.

On each signed `MAILBOX_LIST` page the add-on may supply `can_create: true` and a top-level `oauth_providers` array containing a unique subset of `google_workspace` and `microsoft_365`. Require current native administrator privileges, both approved provider transports and broker support. Enforce these conditions again on native creation. An existing mailbox's `oauth_provider`, address or server name cannot grant enrollment.

Provision `secret://tenants/{tenantId}/mailbox-oauth/registrations/{provider}` through the same audited manager as the target records below. Its single string field `value` holds compact JSON with exactly `schema` (1), `approved` (true), `revision` (new UUID per change), `tenantId`, `instanceId`, `provider`, `clientId` and `redirectUri`. Issue this approval only after verifying the installed client, callback and key provisioning. Remove it before decommissioning or replacing the registration. List and create check the exact HTTPS callback and read only this metadata. Only provider IDs reach the browser.

OAuth `MAILBOX_CREATE` accepts only `operation_id` and `config` with `email`, `name`, `team_id` and `oauth_provider`. It requires a current operator session, write access and recent MFA. A fresh signed list checks readiness for the same applied native membership. The inactive draft still needs separate mailbox approval before authorization. Removing an enrollment registration does not revoke a mailbox grant.

### Interactive mailbox targets

Create [mailboxOAuthTargets](services/control-api/src/mailbox-oauth-target.ts) once per authenticated start or callback request. Resolve the mailbox ID before invoking the OAuth contract. Supply the same resolver to the attempt and grant stores and its `clientSecret` to the exchange. On callback recover the mailbox selection from protected server state and match the route provider. Never return a target to the browser.

Each resolution requires current mailbox write access and recent MFA. Signed `MAILBOX_SHOW` and `TEAM_SHOW` reads must confirm the same applied operator, a manageable active team and an explicit `oauth_provider` on a password-free, non-editable mailbox. The add-on must emit this field only for a validated, package-owned OAuth transport and unambiguous team sender. An older add-on without the field denies OAuth. The target's configuration revision joins the native mailbox version, team version and approval revision with `:`. A change to any part invalidates the authorization.

Provision two records under `secret://tenants/{tenantId}/mailbox-oauth/` through the audited secret manager. Restrict writes to trusted provisioning identities and keep the approving identity, time and reason under a new UUID revision for each change. The resolver has no provisioning endpoint. Both records accept a single string field named `value`.

- `targets/{instanceId}/{mailboxId}` holds compact JSON with exactly `schema` (1), `approved` (true), `revision` (approval UUID), `tenantId`, `instanceId`, `mailboxId`, `teamId`, `mailboxVersion` (native version covering the sender and transports), `provider`, `clientId`, `directoryId`, `accountId` and `redirectUri`. Obtain immutable account and directory identifiers from verified provider administration. Register the exact HTTPS callback `{PUBLIC_PORTAL_BASE_URL}/api/mailbox-oauth/{provider}/callback` at the portal origin, with `google_workspace` or `microsoft_365` as the provider.
- `clients/{provider}/{clientId}` holds the client secret. Rotate it separately from the approval and the attempt and grant keys. Remove the approval to revoke the target.

## Native SMS sender approvals

The [SMS verifier](packages/connectors/src/sms/sender-verification.ts) reads one audited secret at
`secret://tenants/{tenantId}/sms-senders/{connectionId}`. Only independent provisioning identities
may write these records. Confirm tenant ownership and the exact sending account, authorized number,
callback mode and credentials from trusted provider administration. A login or balance check cannot
establish sender rights or possession of a separate callback secret. Leave the record absent if any
part is unknown. Delete it on revocation and issue a fresh revision for every approval or rotation.

Store a single string field `value` containing compact JSON in `JSON.stringify` format. Require
`schema` (1), `revision` (new UUIDv4), `tenantId`, `connectionId`, `version` (the exact numeric
reservation version after consumption), `provider`, `sender` (canonical E.164),
`credentialSha256` and exactly the applicable fields below. Keep approving identity, time and reason
in the provisioning audit under that revision.

| Provider | Additional approval fields | Independently verified credential values |
| --- | --- | --- |
| [Twilio](https://www.twilio.com/docs/usage/webhooks/webhooks-security) `twilio-sms` | `accountSid`, `signing` (explicit null for account-token callbacks, otherwise `{keyId, algorithm}`) | Auth token and, for shared-key signatures, the matching HMAC key |
| [Vonage](https://developer.vonage.com/en/getting-started/concepts/signing-messages) `vonage-sms` | `signedWebhooks` (`HMAC_SHA256`) | API secret as token, exact account API key and signature secret |
| [Unifonic](https://docs.unifonic.com/articles/products-documentation/sms-03-sending-api) `unifonic-sms` | `accountId`, registered `senderId`, `deliveryReportsOnly` (true) | AppSid as token and dedicated report header secret |

Compute `credentialSha256` as the lowercase hex SHA-256 of the UTF-8 bytes of
`JSON.stringify([tenantId, connectionId, version, provider, token, apiKey ?? null, hmacKey ?? null])` from the verified values.
Keep the digest inside the trusted secret manager and verifier. Never log it or accept a digest,
approval flag or secret reference from the setup form. A new reservation requires fresh approval.

Create one `smsSenderVerifier(webhookSecretService)` per authenticated reservation. Pass its
`verifySender` to staging. Keep the proof private, including the Vonage API key used for comparison.
Immediately before adoption call `recheckForAdoption(scope, settings)` on the same instance with the
current server reservation and the same validated provider settings, excluding generated reference
aliases. The one-use check rereads only the approval, compares it with the captured record and rejects
any change to the approval, settings, actor or reservation version. Never reload the primary secret
or accept credential parameters at adoption. Abort on false or loss of the
in-memory handoff. The lifecycle must still authorize the actor, lock and compare the exact stage and
route, and adopt atomically. This verifier alone enables no traffic.
