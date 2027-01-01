import { httpsOrigin, identifier } from "./protocol.ts";

// Call only on the dedicated, cookie-free widget origin. The server resolves
// the active config by public widget ID. Don't echo a request's Origin here.
export function frameDocument({
  widgetId,
  referrer,
  allowedOrigins,
  brand,
}: {
  widgetId: string;
  referrer: string | null;
  allowedOrigins: string[];
  brand: { name: string; welcome?: string };
}) {
  const parentOrigin =
    referrer && URL.canParse(referrer) ? new URL(referrer).origin : null;
  if (
    !identifier(widgetId) ||
    !Array.isArray(allowedOrigins) ||
    !httpsOrigin(parentOrigin) ||
    !allowedOrigins.includes(parentOrigin) ||
    !allowedOrigins.every(httpsOrigin) ||
    typeof brand.name !== "string" ||
    !brand.name.trim() ||
    (brand.welcome !== undefined && typeof brand.welcome !== "string")
  )
    throw new Error("Invalid web chat configuration");

  const config = encodeURIComponent(
    JSON.stringify({
      widgetId,
      parentOrigin,
      brand: { name: brand.name, welcome: brand.welcome },
    }),
  );
  return new Response(
    `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web-chat/frame.css">
<script type="module" src="/web-chat/frame.js"></script>
<main data-chat="${config}"></main>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": `default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'self'; style-src 'self'; font-src 'self'; frame-ancestors ${parentOrigin}`,
      },
    },
  );
}
