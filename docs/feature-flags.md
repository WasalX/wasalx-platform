# Feature flags

Operators switch product features for everyone or for chosen workspaces under **Settings** in the operator console. This needs the `settings:manage` permission.

- The keys and defaults are in [product-features.ts](../packages/core/src/product-features.ts). Add a feature there, with its name in the billing messages, where plans show it too, and its explanation in the operator console messages.
- `app.feature_enabled(key, default)` is the only check. It answers for the current workspace. Off for everyone wins, then the workspace's own setting, then what its [plan](billing.md) includes, then the platform setting. With nothing stored, the default applies.
- `META_SIGNUP_ENABLED`, `META_COEXISTENCE_ENABLED` and `CLIENT_ROUTING_EXTERNAL_CONNECTORS_ENABLED` are the defaults for their features. A setting saved in the console replaces them. IDs, secret references and other server configuration stay on the server.
- In a control API route, use `@RequiresFeature(key)` with `@Requires(permission)`. Elsewhere, call `productFeatureEnabled(client, key)` inside the workspace's transaction. A route whose feature is off answers 403 with the code `FEATURE_DISABLED`.
- `GET /v1/features` lists what the signed-in workspace has.
- Each change is recorded in `platform_operations_audit_events`, which is also the history shown in the console. A change for one workspace also appears in that workspace's audit log.
