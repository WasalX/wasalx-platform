# Website chat transport

Import `createHttpChatTransport` from `./http.ts` in the trusted embedding website.
Pass the result to the launcher as its transport. Create a fresh instance for
each widget and visitor, and dispose of the previous mount before switching.

```ts
const transport = createHttpChatTransport({ apiOrigin, widgetId });
```

Configure the exact HTTPS API origin and public widget ID on the website.
Use a separate API origin so the browser sends Origin on the streaming GET.
Allow the website origin in CORS with POST, GET, Content-Type, Authorization,
Last-Event-ID and, for attachments, Idempotency-Key. Serve responses with
`Cache-Control: no-store`. Keep credentials, redirects and buffering disabled.

For verified chat, supply `proof(signal)` to obtain a fresh signed visitor
proof from the website backend on each start attempt. Keep the signing key
on that backend. Treat the pre-chat name and email as unverified contact data.

Under `/v1/web-chat/widgets/:widgetId`, use JSON for requests and responses
except the stream and raw file body. Only session creation omits the bearer.

| Request                                                                                  | Success                                                                                           |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| POST `/sessions` with `{requestId,visitor:{name,email?},proof?}` and a UUID request ID   | 200 or 201 with `{token,expiresAt}` in Unix seconds                                               |
| POST `/messages` with `{messageId,text?,mediaIds?}`                                      | 200, 201 or 202 with `{accepted:true,messageId}` matching the submitted ID                        |
| POST `/attachments` with raw bytes, file MIME type and operation ID in `Idempotency-Key` | 200 or 201 with `{id}`                                                                            |
| GET `/events` with optional `Last-Event-ID`                                              | 200 `text/event-stream` with an `id` cursor and JSON `data` of `{type:"reply",id,text}` per event |

For attachments, send a non-empty file with its exact MIME type and byte
length. The browser sets Content-Length for a File body. Omit compression,
multipart framing and filenames. Retry the same bytes with the same
Idempotency-Key (1–128 letters, digits, underscores or hyphens). If the
bytes do not match the declared MIME type, the API returns 422. Keep the
session open so the visitor can choose another file. The ID
identifies a scanned grant scoped to the visitor and connection. Keep uploads
disabled until message intake can consume these grants.

Deduplicate writes server-side by scope, operation and ID. Set `attachments: true`
only when the API enforces scoped grants, scanning and media limits. Send
heartbeat comments more often than every 45 seconds. Resume after the last
complete cursor. Reopen chat after expiry or exhausted reconnects.
