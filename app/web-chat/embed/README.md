# Website chat embed

Use three HTTPS origins for the trusted website, isolated widget and chat API.
The website owns the live transport. React loads inside the frame on first
open. No vendor registration or external script is required.

## Build and serve

From the repository root with locked dependencies installed, build the control
API and the standalone browser assets.

```sh
pnpm run build:services
pnpm exec vite build --config build/web-chat.vite.ts
```

The normal portal and API commands expose no widget routes. To explicitly
start the widget listener from this checkout, supply the control API's
database and Redis settings, trusted proxy hop count, `PORTAL_PUBLIC_ORIGIN`
and these widget settings. Use the compiled control API with the active
web chat binding resolver and its shared rate limits.

```sh
WEB_CHAT_WIDGET_ORIGIN=https://widget.example.test \
WEB_CHAT_WIDGET_PORT=3100 \
node --experimental-strip-types services/control-api/web-chat/serve.mjs
```

- Use a dedicated hostname outside portal cookie scope. A local TLS proxy
  forwards only that HTTPS host to the loopback port, preserves `Host`,
  overwrites `X-Forwarded-Proto` with `https` and sets trusted client IP
  headers. Never set cookies there, serve uploads, or route other paths
  to the portal. Keep the portal's framing denial intact.
- The listener loads only the frame and its dependencies from the Vite
  manifest. Restart it after replacing the build. Do not publish the entire
  directory or cache frame documents.
- Each `GET /web-chat/frames/:widgetId` requires the website's origin-only
  referrer, a working binding for that exact HTTPS origin, and an explicit
  `publicBrand` with `name` and optional `welcome` in the active revision.
  Both fields are trimmed, nonempty plain text. The name is limited to 128
  Unicode code points and the greeting to 512. Other brand fields are rejected.
  Missing branding disables framing. The internal workspace name is never
  used as a fallback. Omit `welcome` to use the localized greeting.
- The referrer selects one allowed CSP ancestor. Authentication remains
  with the API. The frame verifies its top-level parent, origin and widget
  ID before returning a private message port. The launcher checks the child
  window, origin and one-use challenge.

## First-party website

Copy `website.js`, `assets/` and the emitted fonts from `dist/web-chat/` to the website's
`/web-chat/` directory, preserving the relative imports. Allow the widget
origin in the website's `frame-src` and the API origin in `connect-src`.
Use this module on a trusted top-level site whose exact origin is allowed
by the connection. Replace the example origins and public ID.

```js
import { mountWebsiteChat } from "/web-chat/website.js";

const dispose = mountWebsiteChat({
  target: document.body,
  widgetOrigin: "https://widget.example.test",
  apiOrigin: "https://chat-api.example.test",
  widgetId: "support",
  locale: "ar", // or "en"
});
```

This example requires anonymous chat enabled on the active revision. For
verified visitors pass a fresh `proof(signal)` callback from the website's
backend. Keep the signing key there. Name and optional email are unverified.
See the [HTTP contract](../http.md) for CORS, session, message, stream and
proof requirements. Leave attachments off until scoped scanned uploads
are available. The website handles visitor inputs, messages and files.
Tokens stay in memory and never enter frame data, URLs, logs or storage.

Call `dispose()` before removing a mount or changing visitor, connection
or tenant. Close aborts the current session and removes the frame. Reopening
starts fresh. For a custom transport, import `mountWebChat` from
`launcher.js` with its relative assets and pass a fresh `transport` instead
of `apiOrigin` for each widget and visitor.
