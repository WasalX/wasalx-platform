# Server registrations for staged X and TikTok connections

[loadChannelOAuthApps](../services/connector-worker/src/channel-oauth-apps.ts) supplies the existing OAuth protocols with trusted application settings. This is an opt-in server library. No route, state storage, refresh, credential adoption or activation is installed. The [synthetic examples](../tests/channel-oauth-apps.test.mjs) exercise both factories without provider traffic.

## Registration file

Leave `CHANNEL_OAUTH_APPS_FILE` unset to disable setup. Load the versioned deployment file once per configuration snapshot. Its shape is `{ "schemaVersion": 1, "apps": [] }`. Never source it from tenant settings, requests or callback parameters. Keep it outside Git and logs.

Each row requires `tenantId`, `connectionId`, reserved connection `version`, `provider`, `enabled`, `rotationId` and the exact registered HTTPS `redirectUri`. IDs here are lowercase UUIDs. Only one row per tenant and connection is allowed, including disabled rows. The revision is a SHA-256 digest of the schema version and validated row. Change the rotation UUID on every secret rotation and re-enablement. Rebuild the registration snapshot and allowlist together and invalidate superseded grants.

- **X** uses `provider: "x"`, `clientId`, `mode` (`public` or `confidential`), `accountId` (null only for initial binding), `verifiedScopes` and explicit `meteredApproved`. The scope list constrains the requested and returned grant. Independently verify the [account, subscriptions and usage entitlements](x-oauth.md). Legacy signing keys have no OAuth slot.
- **TikTok** uses `provider: "tiktok"`, numeric string `appId`, the exact dashboard `authorizationUrl` and `businessId` (null only for initial binding). Require `businessMessagingApproved`, `privacyReviewPassed`, `accountsApiApproved` and `regionalEligibilityVerified` for the app. Separately enforce [account eligibility](tiktok-business-messaging.md) in `allowsBusiness`, including actual signup region, applicable US review, USDS and owner age. Initial exchange identifies the account before this check. A known account must pass before setup begins.

## Server integration

1. Use the authorized `reserveMessagingConnection` receipt. Call `registration(receipt)` and pin its `revisionId` alongside the receipt on the server. Supply that scope to `x` or `tiktok` per operation. Each `authorize()` call must revalidate the locked tenant, actor, provider and provisioning version, then derive the app digest from a fresh, independently approved registration snapshot. This digest is separate from the connection revision UUID. Never echo the pinned scope. Return null on revocation or mismatch. Both providers recheck immediately before grant acceptance.
2. Construct a dedicated `SidecarSecretResolver` with `trustedExactReferences()`. Provision only a single `value` at each derived `secret://{tenantId}/connections/{connectionId}/{provider}/oauth/{revisionId}/client-secret` slot. Public X has no slot. Never reuse a slot for signing, a user token or another revision. Never expose the allowlist, state, codes, callback queries, links or resolved values in logs or setup projections.
3. Supply the protocol's atomic state and grant operations. For TikTok, `claimExchange` must exclusively claim and return the stored full binding and claim ID after one-use state consumption. Recheck authority, revision, ownership and eligibility atomically at commit. Keep all grant material in the protected credential lifecycle.
