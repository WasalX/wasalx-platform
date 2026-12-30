import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { FileBearerAuthenticator } from "../services/workspace-provider/dist/auth.js";
import { createWorkspaceProviderHandler } from "../services/workspace-provider/dist/server.js";
import { traceCarrierHeadersFrom } from "../packages/observability/dist/index.js";

const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const runProcess = promisify(execFile);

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

test("outbound carriers retain the inbound request id inside an active span", async () => {
  const collector = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { "content-type": "application/x-protobuf" });
    response.end();
  });
  await new Promise((resolve, reject) => {
    collector.once("error", reject);
    collector.listen(0, "127.0.0.1", resolve);
  });
  const address = collector.address();
  assert.ok(address && typeof address === "object");
  try {
    const runtime = new URL(
      "../packages/observability/dist/node.js",
      import.meta.url,
    );
    const observability = new URL(
      "../packages/observability/dist/index.js",
      import.meta.url,
    );
    const { stdout } = await runProcess(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `
          import { startNodeObservability, shutdownNodeObservability } from ${JSON.stringify(runtime.href)};
          import { traceCarrierHeaders, withSpan } from ${JSON.stringify(observability.href)};
          startNodeObservability({ serviceName: "trace-propagation-test" });
          let headers;
          await withSpan(
            "trace-propagation.request-id",
            { carrier: { traceparent: ${JSON.stringify(traceparent)}, tracestate: "vendor=value", requestId: "req-in" } },
            async () => { headers = traceCarrierHeaders(); },
          );
          process.stdout.write(JSON.stringify(headers) + "\\n");
          await shutdownNodeObservability();
        `,
      ],
      {
        env: {
          ...process.env,
          NODE_ENV: "test",
          OTEL_SDK_DISABLED: "false",
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${address.port}`,
          OTEL_EXPORTER_OTLP_TIMEOUT: "2000",
        },
        timeout: 10_000,
      },
    );
    const headers = JSON.parse(stdout.trim().split(/\r?\n/u).at(-1));
    assert.equal(headers["x-request-id"], "req-in");
  } finally {
    await new Promise((resolve) => collector.close(resolve));
  }
});
