import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import test from "node:test";

const bridgeUrl = new URL("../lib/control-plane-data.ts", import.meta.url).href;
const platformProxyUrl = new URL(
  "../app/api/platform-console/%5B...path%5D/route.ts",
  import.meta.url,
).href;
const stubs = new Map([
  [
    "next/headers",
    'export const cookies = async () => ({ get: () => ({ value: "synthetic-session" }) });',
  ],
  [
    "./portal-session-store.ts",
    'export const loadStoredPortalSession = async () => ({ accessToken: "synthetic-access", tenantId: "synthetic-tenant" });',
  ],
  [
    "@wasalx/observability",
    "export const traceCarrierHeaders = () => ({}); export const withSpan = () => {};",
  ],
  [
    "../../../../lib/platform-request-auth",
    'export const authenticatePlatformPortalRequest = async () => ({ accessToken: "synthetic-access" }); export const platformAuthErrorResponse = (error) => { throw error; };',
  ],
  [
    "../../../../lib/platform-oidc.ts",
    'export const platformOidcConfiguration = () => { throw new Error("Unexpected OIDC call"); };',
  ],
]);

test("portal CSV exports preserve the upstream bytes, including one UTF-8 BOM", async (t) => {
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url !== bridgeUrl) return nextLoad(url, context);
      const source = stripTypeScriptTypes(readFileSync(new URL(url), "utf8"), {
        mode: "transform",
      });
      return { format: "module", source, shortCircuit: true };
    },
    resolve(specifier, context, nextResolve) {
      if (
        context.parentURL !== bridgeUrl &&
        context.parentURL !== platformProxyUrl
      )
        return nextResolve(specifier, context);
      const stub = stubs.get(specifier);
      if (stub)
        return {
          url: `data:text/javascript,${encodeURIComponent(stub)}`,
          shortCircuit: true,
        };
      if (specifier.startsWith(".") && !specifier.endsWith(".ts")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const previous = process.env.CONTROL_API_URL;
  process.env.CONTROL_API_URL = "https://control.example";
  t.after(() => {
    if (previous === undefined) delete process.env.CONTROL_API_URL;
    else process.env.CONTROL_API_URL = previous;
  });

  const { exportAuditCsv, exportMetaCostCsv } = await import(bridgeUrl);
  const bytes = new TextEncoder().encode('\uFEFF"label"\r\n"مرحبا"\r\n');
  let upstreamBody = bytes;
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(upstreamBody, {
        headers: { "content-type": "text/csv; charset=utf-8" },
      }),
  );

  const exports = [
    [
      "audit",
      async () =>
        (
          await exportAuditCsv({
            from: "2026-08-01",
            to: "2026-08-02",
            limit: 10,
          })
        ).body,
    ],
    ["Meta usage", () => exportMetaCostCsv("")],
    ["Meta statements", () => exportMetaCostCsv("", true)],
  ];
  for (const [name, download] of exports) {
    await t.test(name, async () => {
      const response = new Response(await download());
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    });
  }

  await t.test("platform console Meta usage", async () => {
    const { GET } = await import(platformProxyUrl);
    const path =
      "meta-costs/tenants/31000000-0000-4000-8000-000000000001/export";
    const response = await GET(
      new Request(`https://portal.example/api/platform-console/${path}`),
      { params: Promise.resolve({ path: path.split("/") }) },
    );
    assert.equal(response.status, 200);
    assert.equal(
      response.headers.get("content-type"),
      "text/csv; charset=utf-8",
    );
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
  });

  await t.test("Meta CSV rejects malformed UTF-8", async () => {
    upstreamBody = new Uint8Array([0xef, 0xbb, 0xbf, 0xff]);
    await assert.rejects(() => exportMetaCostCsv(""), TypeError);
  });
});
