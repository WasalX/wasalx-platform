import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "vite";
import config from "../build/web-chat.vite.ts";
import { portalContentSecurityPolicy } from "../lib/portal-security.ts";
import { webChatPublicBrand } from "../packages/core/src/web-chat-brand.ts";
import { createWidgetHost } from "../services/control-api/web-chat/host.ts";

const website = "https://shop.example.test:8443";
const widgetOrigin = "https://widget.example.test";
const portalOrigin = "https://portal.example.test";
const host = new URL(widgetOrigin).host;
const url = "/web-chat/frames/support";
const headers = {
  host,
  "x-forwarded-proto": "https",
  referer: website + "/",
  "sec-fetch-dest": "iframe",
};
const publicBrand = { name: "الدعم", welcome: "Welcome" };
const allowedOrigins = [website, "https://other.example.test"];
let directory;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), "web-chat-"));
  await build({
    ...config,
    configFile: false,
    logLevel: "error",
    build: { ...config.build, outDir: directory },
  });
  await writeFile(join(directory, "leftover.js"), "private");
});
after(async () => {
  if (directory) await rm(directory, { recursive: true });
});

async function serve(t, resolve = assert.fail) {
  const server = await createWidgetHost({
    directory,
    widgetOrigin,
    portalOrigin,
    trustProxy: () => false,
    resolve,
    onFailure: () => 503,
  });
  t.after(() => server.close());
  return server;
}

test("the website entry imports its real transport and requires three origins", async (t) => {
  const { mountWebsiteChat } = await import(
    pathToFileURL(join(directory, "website.js"))
  );
  Object.assign(globalThis, { location: { origin: website } });
  t.after(() => Reflect.deleteProperty(globalThis, "location"));
  for (const apiOrigin of [website, widgetOrigin])
    assert.throws(
      () => mountWebsiteChat({ widgetOrigin, apiOrigin }),
      /separate chat API/,
    );
  assert.throws(
    () =>
      mountWebsiteChat({
        widgetOrigin,
        apiOrigin: "http://api.example.test",
        widgetId: "support",
      }),
    /Invalid web chat exchange/,
  );
});

test("only the built frame graph is served with the correct bytes and types", async (t) => {
  const server = await serve(t);
  const manifest = JSON.parse(
    await readFile(join(directory, ".vite/manifest.json"), "utf8"),
  );
  const frame = manifest["app/web-chat/embed/frame.tsx"];
  const paths = [
    frame.file,
    ...frame.imports.map((key) => manifest[key].file),
    ...frame.assets,
    ...frame.css,
  ];
  assert.ok(paths.some((file) => file.endsWith(".woff2")));
  for (const file of paths) {
    const response = await server.inject({ url: "/web-chat/" + file, headers });
    assert.equal(response.statusCode, 200, file);
    assert.equal(
      response.headers["cross-origin-resource-policy"],
      "same-origin",
    );
    assert.equal(response.headers["x-content-type-options"], "nosniff");
    assert.equal(response.headers["set-cookie"], undefined);
    assert.equal(
      response.headers["content-type"].split(";")[0],
      file.endsWith(".js")
        ? "text/javascript"
        : file.endsWith(".css")
          ? "text/css"
          : "font/woff2",
    );
    assert.deepEqual(
      response.rawPayload,
      await readFile(join(directory, file)),
    );
  }
  for (const path of [
    "/",
    "/login",
    "/v1/web-chat/widgets/support/sessions",
    "/web-chat/.vite/manifest.json",
    "/web-chat/frame.js.map",
    "/web-chat/leftover.js",
    "/web-chat/launcher.js",
    "/web-chat/website.js",
    "/web-chat/%2e%2e/leftover.js",
    "/web-chat/frame.js?token=private",
    "/web-chat/%66rame.js",
  ]) {
    const response = await server.inject({ url: path, headers });
    assert.equal(response.statusCode, 404, path);
    assert.equal(response.body, "");
  }
});

test("a fresh active binding selects only its public brand and exact parent on every open", async (t) => {
  for (const path of ["/", "/app", url])
    assert.match(portalContentSecurityPolicy(path), /frame-ancestors 'none'/u);
  const calls = [];
  let active = true;
  const server = await serve(t, async (id, origin) => {
    calls.push([id, origin]);
    return active
      ? {
          allowedOrigins,
          publicBrand: {
            name: "  الدعم  ",
            welcome: " Welcome ",
            key: "private",
          },
          secretReference: "private",
          tenantId: "private",
        }
      : null;
  });
  const response = await server.inject({ url, headers });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(response.headers["access-control-allow-origin"], undefined);
  assert.ok(
    response.headers["content-security-policy"].endsWith(
      "frame-ancestors " + website,
    ),
  );
  assert.doesNotMatch(response.body, /private|other\.example/u);
  assert.deepEqual(
    JSON.parse(
      decodeURIComponent(response.body.match(/data-chat="([^"]+)"/u)[1]),
    ),
    {
      brand: publicBrand,
      widgetId: "support",
      parentOrigin: website,
    },
  );
  active = false;
  assert.equal((await server.inject({ url, headers })).statusCode, 404);
  assert.deepEqual(calls, [
    ["support", website],
    ["support", website],
  ]);
});

test("deny invalid authority, scope, credentials and ambiguous navigation before lookup", async (t) => {
  for (const origin of [
    undefined,
    "http://widget.example.test",
    portalOrigin,
    portalOrigin + ":9443",
    portalOrigin + ".",
    widgetOrigin + "/",
  ])
    await assert.rejects(
      createWidgetHost({ widgetOrigin: origin, portalOrigin, directory }),
      /Separate HTTPS/,
    );
  let calls = 0;
  const server = await serve(t, async () => {
    calls++;
    return null;
  });
  for (const override of [
    { host: "portal.example.test", "x-forwarded-host": host },
    { host: [host, "portal.example.test"] },
    { "x-forwarded-proto": "http" },
    { "sec-fetch-dest": "document" },
    { cookie: "session=private" },
    { authorization: "Bearer private" },
    { "x-wasalx-tenant-id": "private" },
    { origin: "https://elsewhere.example.test" },
    ...[
      "",
      "null",
      website + "/path",
      website + "/?id=1",
      widgetOrigin + "/",
      "https://private@shop.example.test:8443/",
      [website + "/", widgetOrigin + "/"],
    ].map((referer) => ({ referer })),
  ]) {
    const response = await server.inject({
      url,
      headers: { ...headers, ...override },
    });
    assert.equal(response.statusCode, 404, JSON.stringify(override));
    assert.equal(response.body, "");
  }
  for (const method of ["POST", "HEAD", "OPTIONS"])
    assert.equal(
      (await server.inject({ method, url, headers })).statusCode,
      404,
    );
  for (const path of [
    url + "?token=private",
    url + "/other",
    url + "%2F",
    url + "a".repeat(128),
  ])
    assert.equal((await server.inject({ url: path, headers })).statusCode, 404);
  assert.equal(calls, 0);
});

test("missing brand, unapproved port and unavailable binding never expose configuration", async (t) => {
  for (const [resolve, status] of [
    [async () => ({ allowedOrigins, name: "private" }), 404],
    [async () => ({ allowedOrigins, publicBrand: { name: " " } }), 503],
    [
      async () => ({
        allowedOrigins: ["https://shop.example.test"],
        publicBrand,
      }),
      404,
    ],
    [
      async () => {
        throw new Error("private");
      },
      503,
    ],
  ]) {
    const server = await serve(t, resolve);
    const response = await server.inject({ url, headers });
    assert.equal(response.statusCode, status);
    assert.equal(response.body, "");
    assert.equal(response.headers["cache-control"], "no-store");
    assert.match(
      response.headers["content-security-policy"],
      /frame-ancestors 'none'/u,
    );
  }
});

test("public brand accepts only bounded, nonblank name and optional greeting", () => {
  assert.deepEqual(webChatPublicBrand.parse({ name: "  الدعم " }), {
    name: "الدعم",
  });
  const maximum = { name: "أ".repeat(128), welcome: "💬".repeat(512) };
  assert.deepEqual(webChatPublicBrand.parse(maximum), maximum);
  for (const brand of [
    null,
    {},
    { name: " " },
    { name: "a".repeat(129) },
    { name: "a\u202eb" },
    { name: "a", welcome: 42 },
    { name: "a", welcome: "  " },
    { name: "a", welcome: "x\ny" },
    { ...maximum, welcome: maximum.welcome + "x" },
    { ...publicBrand, secretReference: "private" },
  ])
    assert.equal(webChatPublicBrand.safeParse(brand).success, false);
});
