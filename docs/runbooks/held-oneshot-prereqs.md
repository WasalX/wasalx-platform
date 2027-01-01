# Held one-shot prerequisites

A prerequisite is held when it has at least one active success-dependent and
every such dependent is in `devHeldServices`. A non-held dependent keeps the
exit-zero requirement. An unreferenced one-shot keeps its previous treatment.
The synthetic [dependency example](held-oneshot-prereqs.json) records this
classification; it is not runtime or candidate qualification evidence.

The preimage records `heldPrerequisites` and includes those prerequisites in
`heldServices`. Validation recomputes the mapping from the rendered model.
Held installation and smoke preserve stopped prerequisites and their actual
exit codes. A failed prerequisite is not successful execution evidence.

Held containers may retain historical restart counts. Each count is recorded
in `services[].restartCount`; non-held containers still require zero. Release
refuses a sender or prerequisite whose current count differs from its record.
The pre-start check binds that history; starting a container resets its count
to zero, and any non-zero count after the phase is refused. Held-stack smoke
preserves recorded counts only for the same still-held container; new containers
must have zero restarts.

## Release a held sender

Set `WASALX_TEST_RECIPIENT_ALLOWLIST` to `[]` or the owner's test numbers as a JSON array; missing or empty refuses all recipients in every environment, malformed values refuse startup, and only the explicit literal `*` disables the fence for unrestricted production.

Run from an exact clean candidate on the approved qualification host, with
the private environment and digest-bound preimage produced by held installation:

Set `WASALX_INSTALL_EXPECTED_HOSTNAME` in the operator process environment to
the approved guest hostname before every installer stage or full stack
verification. The hostname must match exactly; missing, empty or mismatched
values refuse before installer actions. There is no default.

For a guarded DEV install, pass `--dev-skip-public-webhook-preflight` on every
installer stage, including `verify-hosted`. The installer writes
`public webhook preflight skipped by DEV option` once to stderr. In the Compose
stages, this default-off option replaces the public webhook check with a local
notice. Stack verification records the skip in its receipt. The installer
refuses the option for staging, production and rehearsals. The webhook origin
must still be configured.

When admitting DEV review origins with `--dev-review-origin` and
`--dev-review-identity-origin`, also set `WASALX_DEV_REVIEW_ORIGIN_SUFFIX` to the
approved hostname suffix. Keep it set for subsequent stages and full stack
verification using that DEV preimage. The origins must be distinct canonical
HTTPS origins whose hostnames match that literal suffix.
Missing or empty suffix configuration refuses review-origin admission.
Supply both values privately; never commit operator hostnames or domains.

```sh
node scripts/release/installer-stages.mjs release-held \
  --env-file /absolute/private/full.env \
  --project-name wasalx-live \
  --dev-preimages /absolute/private/dev-preimages.json \
  --dev-preimages-sha256 <sha256-of-that-file> \
  --service waha-gows
```

Only a recorded held sender can be selected. Cold-held admission is refused.
The normal preflight, approved host, stage lock, clean candidate, immutable-image
checks, project and retained authentication bindings still apply.

Each held prerequisite runs once with `up --no-deps --no-build --pull never
--abort-on-container-exit --exit-code-from`. Both the command and inspected
exit status must be zero. Failure leaves the sender stopped with no automatic
retry. The sender then uses `up --no-deps --no-build --pull never --detach --wait`;
running state and configured health are checked. Other preserved, non-held
services remain bound to their preimages. The original record is not rewritten.

Release ends the selected sender's stopped hold. Historical held-stack smoke
does not describe its new running state. Source-input equivalence does not
relax exact SHA, tree, Dockerfile, build-context or package identity checks.
Runtime install/release and provider acceptance require separate evidence.

## Verify an existing Keycloak installation

Select `WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing` when rerunning
`keycloak-bootstrap` against a populated identity service. It checks both
realms, the seeded owner and operator, the isolation owner when configured by
email, and all three bootstrap clients. Failed, missing, ambiguous or
unexpected lookups cause a nonzero exit before any writes. After those checks
pass, it reconciles the three client configurations using the configured public
origins and preserves existing user profiles, passwords and TOTP enrollment.

Fresh Compose installations use `WASALX_KEYCLOAK_BOOTSTRAP_MODE=reconcile` by
default to initialize the identities imported with the realms. Reconciliation
can reset passwords and change realm, client and user settings.
See the [DEV guest runner contract](../../scripts/dev-install/README.md#existing-dev-keycloak).

## Provision a full-stack invitee

Set `WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST` in the private Compose environment.
On DEV, use a JSON array of exact, approved test email addresses or `[]` to
deny all mail. For staging and production, set the explicit value `*` for
unrestricted mail. Helm supplies `*` in staging and production. Its development
invitation mailer reads the policy from its Secret. A missing or invalid policy
fails startup. Invitation deliveries
outside the list fail without retrying. Set the separate
`WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED` switch to `true` only when testing
password reset mail for an approved recipient. Leave it off for other mail
tests. Apply changes through the guarded installer procedure. On an existing
realm, run the approved Keycloak bootstrap reconciliation before testing the
self-service password reset link.

Upgrade the full Compose files and Keycloak image together. The Compose
command requires the fenced providers, so an older image fails startup.

Invitees create their own account from the invitation, and staff see their signed-in devices and authenticator apps on the account page, once `WASALX_FULL_IDENTITY_PROVISIONER_SECRET` is set in the private Compose environment. Use 32 to 256 random printable characters, for example from `openssl rand -hex 32`, then run the approved Keycloak bootstrap and restart the control API. The bootstrap adds the `wasalx-account-provisioner` client, whose only roles are `manage-users`, `manage-identity-providers` and `view-events` in the `wasalx` realm. The control API also copies password changes and new authenticator apps from the Keycloak history into the audit log each minute. Keycloak keeps that history for 30 days, so a longer outage loses the older entries. To rotate the secret, change the value and repeat both steps.

The same secret lets operators create a workspace with only the owner's name and email. The owner's invitation is sent when setup completes, and an operator can send it again from the workspace page. Without the secret, the console asks for the owner's sign-in ID. The invited address cannot be changed later, because the workspace's case service is already tied to that account.

It also turns on company sign-in in workspace settings. An owner enters the OpenID Connect address, client ID and client secret of their provider, proves their email domains with a DNS record, tries the sign-in, and can then require it. The control API needs outbound DNS and HTTPS for this, and Keycloak needs outbound HTTPS to each provider. The provider must send an `email` claim. Direct help-desk sign-in does not enforce the requirement.

For SAML, supply the service provider entity ID, company sign-in URL and public signing certificate. The signed assertion must include the `email` attribute. On upgrade, reconcile the portal client with the Keycloak bootstrap and save each existing OIDC and SAML provider again to install its session mapper and repair any legacy SAML certificate. Sign in again afterwards. The control API requires a session from the current provider, a matching SAML assertion address for SAML, and a verified domain at sign-in and on each request.

The provider must be on the public internet, on any port. The control API checks its addresses when an owner saves them, and the Keycloak image refuses HTTPS calls to private addresses afterwards, in case the provider's DNS changes. Keycloak may always reach the portal host in `WASALX_PORTAL_PUBLIC_ORIGIN`, so signing out works on a private network. If its sign-out calls reach the help desk, or another WasalX service, over HTTPS at a private address, list those host names, separated by commas, in `WASALX_KEYCLOAK_PRIVATE_HTTPS_HOSTS`. The Compose setup reaches the help desk over internal HTTP and needs no value. Calls through an HTTPS proxy are checked by the proxy instead.

Without that secret, the invitee needs an email-verified account in the `wasalx` realm before accepting an invitation. Confirm control of the invitation address before provisioning.
On the full-stack host, set `private_dir` to a directory outside the checkout owned by UID 1000 with mode `0700`. Set `email_file` to a private file containing the address on one line.
Set `project` and `full_env` to the running stack's Compose project and private environment. The output filename must be new.
```sh
docker compose --env-file "$full_env" -p "$project" -f compose.yaml -f compose.full.yaml --profile full run --rm --no-deps -T \
  -v "$private_dir:/out" -e WASALX_INVITEE_OUTPUT_FILE=/out/invitee.json --entrypoint "node /bootstrap/provision-invitee.mjs" keycloak-bootstrap < "$email_file"
```
After `PASS`, share `invitee.json` privately with the verified recipient and remove the operator copy. Have the invitee change the temporary password and enroll TOTP at first sign-in, then open the invitation. If provisioning fails during or after creation, inspect the account in Keycloak before trying again.
