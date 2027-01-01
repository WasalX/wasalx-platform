# Rotating X and TikTok credentials

Use [bindChannelOAuthRefresh](../services/control-api/src/channel-oauth-refresh.ts) once per authorized refresh. It implements the refresh operations of the X store and TikTok lifecycle. It installs no route, scheduler, initial exchange, secret writer or publisher.

The active published revision stores [ChannelRefresh.oauth](../packages/core/src/channel-oauth-refresh.ts) under `configuration.oauth`. Keep the original registration version, approval ID and registration digest across rotations. During refresh, X `revision` and TikTok `revisionId` identify the active credential via `primaryId`. The server scope pins the current connection version and published revision UUID separately. X has no refresh expiry field. Only X grants with `offline.access` carry a refresh slot. TikTok requires both that slot and the provider’s refresh expiry.

Read current independent app and account evidence at each check, including provider eligibility and consent. Resolve the TikTok client secret from the pinned server registration. The owned refresh slot holds a single `value`. Stage new credentials in fresh slots outside the transaction and adopt them with the supplied transaction client. Publication must install the exact successor at version + 1 and return its new revision UUID for readback.

A claim commits before secret resolution. Its ten-minute deadline limits completion only. After any ambiguous failure, reauthorize with fresh credentials. Never clear the marker, retry the old token or revoke a newer grant.

## First publication

Bind [bindChannelOAuthPublication](../services/control-api/src/channel-oauth-publication.ts) once per authorized callback. Supply its adopter and publisher together. The shared adopter locks the operator’s original membership, catalog, reservation and credential set. Only its transaction and frozen references may publish. Confirm the exact prior installation claim against fresh server approval and independent subscription evidence. A missing claim, expired grant, changed approval or mismatched route aborts adoption.

The first revision pins the OAuth metadata, claim ID and route and subscription digests. For X, keep the catalog disabled and publish only the capabilities verified for the approved XAA events and scopes. TikTok requires app-level direct messaging for the approved business. This confers no permission to contact a peer.

Keep this internal continuation unmounted. Integration requires prior provider confirmation outside the transaction, a shared binder for the preverified route digest and independent readback of that exact active route. Issuing a random replacement token cannot satisfy this check. Before enabling X refresh, verify its effective revision capabilities independently of the disabled catalog. Successor publication and runtime subscription authorization remain separate.
