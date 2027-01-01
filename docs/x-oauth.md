# X OAuth 2.0 for tenant-owned apps

[createXOAuth](../packages/connectors/src/x/oauth.ts) implements the server-side protocol only. The [tests](../tests/x-oauth.test.mjs) simulate X and persistence. They establish no developer app approval, account access, subscription, quota, or billing entitlement.

## Access and scopes

Use an approved X app with OAuth 2.0 enabled and the deployment's exact HTTPS callback registered. [X's PKCE guide](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code) and [token requests](https://docs.x.com/fundamentals/authentication/oauth-2-0/user-access-token) distinguish public clients (form client ID) from confidential clients (HTTP Basic). Both use S256. Exchange the code immediately because X limits it to 30 seconds.

| Operation                                                                                                                      | Selected scopes                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| [Bind the signed-in account](https://docs.x.com/x-api/users/user-lookup-me)                                                    | `tweet.read` and `users.read`                           |
| [Read DMs](https://docs.x.com/x-api/direct-messages/get-dm-events)                                                             | Add `dm.read`                                           |
| [Send DMs](https://docs.x.com/x-api/direct-messages/manage/quickstart)                                                         | Add both `dm.read` and `dm.write` to the account scopes |
| [Reply publicly](https://docs.x.com/x-api/posts/create-post)                                                                   | Add `tweet.write`                                       |
| [Upload media](https://docs.x.com/x-api/media/upload-media)                                                                    | Add `media`                                             |
| [Rotate credentials](https://docs.x.com/fundamentals/authentication/oauth-2-0/oauth-1-0a-token-exchange#refresh-access-tokens) | Add `offline.access` to the selected set                |

A successful grant alone cannot enable metered operations, media, or webhook subscriptions. The [Account Activity quickstart](https://docs.x.com/x-api/account-activity/quickstart) specifies three-legged OAuth 1.0a for subscribing a user. The [subscription reference](https://docs.x.com/x-api/account-activity/create-subscription) also lists OAuth 2.0 user tokens. Require independent subscription verification and keep legacy OAuth 1.0a outside this flow.

## Server integration contract

- Supply the callback URI from trusted deployment configuration. Authorize the current tenant, connection and staff user before start and callback. Preserve duplicate query parameters for validation. Exclude callback queries, authorization links, headers, request bodies and credentials from logs and traces.
- Implement `XOAuthStore` behind tenant isolation. Resolve only the connection's owned `secret://` credentials, pin the X account after initial binding and change the revision whenever app configuration or credentials change.
- Encrypt verifiers and tokens. Atomically consume an unexpired transaction by tenant, connection, staff user and state hash. Expire unused rows after ten minutes. Reject superseded attempts at commit.
- Before exchange, `claimRefresh` must atomically match tenant, connection, revision, account, client ID, mode and scope set and exclusively claim the single-use token. Return `null` without modifying the grant on mismatch or contention.
- Verify the returned account with `/2/users/me` on both flows. Atomically replace the token pair and expiry and advance the revision under the same claim, prior revision and account before exposing access to the connector. If rotation is ambiguous or the replacement cannot be verified or saved, require reauthorization. Never retry the old token.
