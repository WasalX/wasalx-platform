import fastify, { type FastifyReply } from "fastify";
import { frameDocument } from "../../../app/web-chat/embed/document.ts";
import {
  httpsOrigin,
  identifier,
} from "../../../app/web-chat/embed/protocol.ts";
import { loadFrameAssets } from "./assets.ts";

type PublicConfiguration = {
  allowedOrigins: string[];
  publicBrand?: Parameters<typeof frameDocument>[0]["brand"];
};

type Options = {
  directory: string;
  widgetOrigin: string;
  portalOrigin: string;
  trustProxy: (address: string, hop: number) => boolean;
  resolve: (
    widgetId: string,
    origin: string,
    address: string,
  ) => Promise<PublicConfiguration | null>;
  onFailure: (requestId: string, error: unknown) => 429 | 503;
};

function deny(reply: FastifyReply, status = 404) {
  return reply.code(status).send();
}

// Node discards additional Host and Referer values in request.headers.
function duplicated(raw: string[], name: string) {
  let found = false;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() !== name) continue;
    if (found) return true;
    found = true;
  }
  return false;
}

export async function createWidgetHost({
  directory,
  widgetOrigin,
  portalOrigin,
  trustProxy,
  resolve,
  onFailure,
}: Options) {
  if (
    !httpsOrigin(widgetOrigin) ||
    !httpsOrigin(portalOrigin) ||
    new URL(widgetOrigin).hostname.replace(/\.+$/u, "") ===
      new URL(portalOrigin).hostname.replace(/\.+$/u, "")
  )
    throw new Error("Separate HTTPS widget and portal hosts are required");

  const assets = await loadFrameAssets(directory);
  const host = new URL(widgetOrigin).host;
  const server = fastify({
    trustProxy,
    exposeHeadRoutes: false,
    routerOptions: {
      onBadUrl: (_path, _request, response) =>
        response.writeHead(400, { "Cache-Control": "no-store" }).end(),
    },
  });
  server.addHook("onRequest", async (request, reply) => {
    reply.headers({
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    });
    const { headers } = request;
    // Only the local TLS terminator may reach the listener. Require the
    // original Host, never the forwarded host or a client-selected tenant.
    if (
      request.method !== "GET" ||
      headers.host !== host ||
      duplicated(request.raw.rawHeaders, "host") ||
      headers["x-forwarded-proto"] !== "https" ||
      headers.cookie !== undefined ||
      headers.authorization !== undefined ||
      headers["x-wasalx-tenant-id"] !== undefined
    )
      return deny(reply);
  });
  server.setNotFoundHandler((_request, reply) => deny(reply));
  server.setErrorHandler((error, request, reply) =>
    deny(reply, onFailure(request.id, error)),
  );
  server.get("/*", async (request, reply) => {
    const asset = assets.get(request.url);
    if (asset)
      return reply
        .header("cross-origin-resource-policy", "same-origin")
        .type(asset.type)
        .send(asset.body);

    const prefix = "/web-chat/frames/";
    const widgetId = request.url.slice(prefix.length);
    const { referer, origin, "sec-fetch-dest": destination } = request.headers;
    // The launcher sets referrerPolicy=origin. Do not normalize credentials,
    // paths, query strings, or an ambiguous second Referer into an origin.
    const website = referer?.slice(0, -1);
    if (
      !request.url.startsWith(prefix) ||
      !identifier(widgetId) ||
      !httpsOrigin(website) ||
      duplicated(request.raw.rawHeaders, "referer") ||
      website.length > 2048 ||
      referer !== website + "/" ||
      website === widgetOrigin ||
      (origin !== undefined && origin !== website) ||
      (destination !== undefined && destination !== "iframe")
    )
      return deny(reply);

    const config = await resolve(widgetId, website, request.ip);
    if (!config?.publicBrand || !config.allowedOrigins.includes(website))
      return deny(reply);
    const response = frameDocument({
      widgetId,
      referrer: referer,
      allowedOrigins: config.allowedOrigins,
      brand: config.publicBrand,
    });
    response.headers.forEach((value, key) => reply.header(key, value));
    return reply.send(await response.text());
  });
  return server;
}
