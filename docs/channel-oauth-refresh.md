# Rotating X and TikTok credentials

Use [bindChannelOAuthRefresh](../services/control-api/src/channel-oauth-refresh.ts) once per authorized refresh. It implements the refresh operations of the X store and TikTok lifecycle. It installs no route, scheduler, initial exchange, secret writer or publisher.

The active published revision stores [ChannelRefresh.oauth](../packages/core/src/channel-oauth-refresh.ts) under `configuration.oauth`. Keep the original registration version, approval ID and registration digest across rotations. During refresh, X `revision` and TikTok `revisionId` identify the active credential via `primaryId`. The server scope pins the current connection version and published revision UUID separately. X has no refresh expiry field. Only X grants with `offline.access` carry a refresh slot. TikTok requires both that slot and the provider’s refresh expiry.

## Connector integration

Call [loadChannelOAuthApps](../services/connector-worker/src/channel-oauth-apps.ts) with the protected [registration and approval file](channel-oauth-apps.md). Supply a dedicated exact-reference sidecar resolver. Bind once for each server-authorized operation.

```ts
await apps.refresh({
  scope,
  authorize: readAuthorizedActiveGrant,
  secrets: appSecrets,
  bind: (binding) =>
    bindChannelOAuthRefresh({
      db,
      principal,
      requestId,
      resolve,
      stage,
      ...binding,
    }),
});
```

### Required server inputs

1. **Live authorization.** Derive `scope` from the authorized published revision. Provide a separate `authorize()` reader that reauthorizes the actor and returns the locked current `{ scope, oauth }` or null on each call. Never echo job fields or cached data. The binder’s internal `current()` runs inside claim and replacement transactions and is unavailable as a standalone reader.
2. **Independent account evidence.** At initial TikTok adoption, use the provider-verified account and grant passed to `acceptGrant` for identity, granted scope, advanced access and token lifetimes. Store credentials only in owned slots. Separately obtain current `consentedScope` and `hasAdvancedAccess` from the account approval authority. Even a verified provider grant cannot authorize refresh if either field is missing. Request fresh approval before rotation.

### Refresh checks

- The connector rereads the app and account at each boundary. Only token lifetimes and credential UUIDs come from the active grant. The approved account supplies identity even when the original registration did not yet specify it. Changes to the approval, consent, actor, registration or active revision invalidate the operation. TikTok needs independent scope and advanced-access evidence before refresh. The returned scope set must exactly match consent before any identity check. Both providers recheck replacement access-token expiry after reauthorization immediately before every identity request.
- Pass the supplied `scope`, synchronous `evidence` and `clientSecret` callbacks unchanged into the binder. A confidential X app resolves its exact client secret after the claim. Public X needs none. The TikTok binder calls the resolver after claiming the refresh slot. Setup, callback exchange and delivery cannot be used as refresh fallbacks.

The owned refresh slot holds a single `value`. Stage new credentials in fresh slots outside the transaction and adopt them with the supplied transaction client. Publication must install the exact successor at version + 1 and return its new revision UUID for readback.

A claim commits before secret resolution. Its ten-minute deadline limits completion only. After any ambiguous failure, reauthorize with fresh credentials. Never clear the marker, retry the old token or revoke a newer grant.
