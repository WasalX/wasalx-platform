# Website chat embed

This standalone entry has no portal route, deployment or default transport.
Expose it only with an active website connection and a working parent
transport for that connection. Build with
`pnpm exec vite build --config build/web-chat.vite.ts`. The launcher imports
only the small shared module. React loads inside the frame on first open.

## Widget host

Serve the build under `/web-chat/` on a dedicated HTTPS origin outside the
portal's cookie scope. Serve only trusted widget assets there, with no portal
routes, cookies, redirects or user uploads. Retain the portal's global framing
denial. The website must allow this one origin in its own `frame-src`.

For `GET /web-chat/frames/:widgetId`, resolve the public ID to the active
tenant connection, validated origin list and public brand on the server.
Pass these to `frameDocument({widgetId, allowedOrigins, brand, referrer:
request.headers.get("referer")})` and return the response with its headers.
Reject missing, inactive, invalid or unapproved requests. The origin-only
referrer selects one configured ancestor without disclosing the rest. It is
not authentication. The frame also verifies the actual top-level parent
window, origin and widget ID, and returns a private port to that origin.
The launcher checks its own child window, origin and one-use challenge.

## Website

Serve the built launcher and its relative module imports from the embedding
website. Pass a fresh, scoped `ChatTransport` for each widget and visitor.

```js
import { mountWebChat } from "/web-chat/launcher.js";

const dispose = mountWebChat({
  target: document.body,
  widgetOrigin: "https://widget.example.test",
  widgetId: "support",
  locale: "ar",
  transport,
});
```

Call `dispose()` before removing the mount or changing visitor, connection
or tenant. Close aborts the current session and removes the frame. Reopening
starts fresh. The parent transport sees visitor inputs, messages and files.
Use only on a trusted first-party website.

- Start from the embedding page so the browser supplies its real Origin.
  Keep the visitor name, optional email and request ID for scoped pre-chat
  handling. The connector's session body accepts only `{}` or `{proof}`.
  Never infer verified identity from pre-chat fields.
- Keep the bearer in parent memory. Use bounded fetch with credentials omitted,
  redirects rejected and Authorization headers, including for SSE. Never put
  proofs or tokens in frame data, URLs, logs or storage.
- Preserve request IDs across retries. Map sends to `{messageId, text?, mediaIds?}`
  using the request ID and any accepted upload ID. Omit upload capability
  until scoped attachments work. Stop all requests and streams on abort.
