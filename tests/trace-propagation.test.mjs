import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileBearerAuthenticator } from "../services/workspace-provider/dist/auth.js";
import { createWorkspaceProviderHandler } from "../services/workspace-provider/dist/server.js";
import { traceCarrierHeadersFrom } from "../packages/observability/dist/index.js";

const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

test("W3C trace and request identity survive a provider HTTP hop", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "wasalx-trace-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, "token");
  await writeFile(
    tokenFile,
    "provider-token-that-is-at-least-thirty-two-bytes",
    { mode: 0o600 },
  );
  const server = createServer(
    createWorkspaceProviderHandler(
      {
        ready: async () => ({
          ready: true,
          database: true,
          providerControlPlane: true,
        }),
        execute: async () => ({ status: "READY" }),
      },
      new FileBearerAuthenticator(tokenFile),
    ),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  const response = await fetch(`http://127.0.0.1:${address.port}/health/live`, {
    headers: {
      traceparent,
      tracestate: "vendor=value",
      "x-request-id": "req-trace-regression",
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-request-id"), "req-trace-regression");
  assert.match(
    response.headers.get("traceparent") ?? "",
    /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-0[01]$/u,
  );
  assert.equal(response.headers.get("tracestate"), "vendor=value");
});

test("proxy carriers keep trace headers and a bounded request id", () => {
  const headers = traceCarrierHeadersFrom({
    traceparent,
    tracestate: "vendor=value",
    requestId: "req-trace-regression",
  });
  assert.equal(headers["x-request-id"], "req-trace-regression");
  assert.match(
    headers.traceparent ?? "",
    /^00-4bf92f3577b34da6a3ce929d0e0e4736-[0-9a-f]{16}-0[01]$/u,
  );
  assert.equal(headers.tracestate, "vendor=value");
});
