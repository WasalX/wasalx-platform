import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import test, { mock } from "node:test";
import {
  ClamAvMediaScanner,
  MediaRuntimeError,
  MetaMediaDownloader,
  S3MediaStorage,
  WahaMediaDownloader,
} from "../services/connector-worker/dist/services/connector-worker/src/media-runtime.js";
import {
  WahaWorkerMonitor,
  probeWahaWorker,
} from "../services/connector-worker/dist/services/connector-worker/src/waha-worker-registry.js";
import {
  botActionAgent,
  safeHttpsRequest,
} from "../services/connector-worker/dist/services/connector-worker/src/bot-action.js";

const CHUNK = 64 * 1_024;
const turn = () => new Promise((resolve) => setImmediate(resolve));
async function until(condition, label) {
  for (let turns = 0; turns < 2_000; turns += 1) {
    if (condition()) return;
    await turn();
  }
  assert.fail(`never reached: ${label}`);
}

function sampleBytes(length) {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1)
    bytes[index] = (index * 31 + (index >> 16)) & 255;
  return bytes;
}

function expectedInstream(bytes) {
  const parts = [Buffer.from("zINSTREAM\0")];
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    const chunk = bytes.subarray(offset, offset + CHUNK);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(chunk.length);
    parts.push(size, chunk);
  }
  parts.push(Buffer.alloc(4));
  return Buffer.concat(parts);
}

class FakeClamSocket extends EventEmitter {
  destroyed = false;
  ended = false;
  blocked = false;
  writes = [];
  setTimeout(_milliseconds, onTimeout) {
    this.onTimeout = onTimeout;
    return this;
  }
  write(frame) {
    assert.equal(
      this.blocked,
      false,
      "a frame was written while the socket was full",
    );
    assert.equal(
      this.destroyed,
      false,
      "a frame was written after the socket was destroyed",
    );
    this.writes.push(Buffer.from(frame));
    this.blocked = this.writes.length % 2 === 0;
    return !this.blocked;
  }
  drain() {
    this.blocked = false;
    this.emit("drain");
  }
  end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
  }
}

test("ClamAV streaming pauses on a full socket, resumes on drain and keeps every frame identical", async () => {
  const bytes = sampleBytes(CHUNK * 5 + 123);
  const socket = new FakeClamSocket();
  const scan = new ClamAvMediaScanner("clamav", 3310, 1_000, () => socket).scan(
    bytes,
    "image/png",
  );
  socket.emit("connect");
  assert.equal(
    socket.writes.length,
    2,
    "only the frames before the first full signal are written",
  );
  await turn();
  assert.equal(socket.writes.length, 2, "nothing more is written until drain");
  let drains = 0;
  while (!socket.ended) {
    const before = socket.writes.length;
    socket.drain();
    drains += 1;
    assert.ok(socket.writes.length - before <= 2);
    assert.ok(drains < 100, "the stream must finish");
  }
  assert.ok(drains > 1);
  assert.equal(socket.listenerCount("drain"), 0);
  assert.deepEqual(Buffer.concat(socket.writes), expectedInstream(bytes));
  socket.emit("data", Buffer.from("stream: OK\0"));
  socket.emit("end");
  assert.deepEqual(await scan, { state: "CLEAN", engine: "clamav" });
});

for (const [name, interrupt] of [
  ["error", (socket) => socket.emit("error", new Error("reset"))],
  ["close", (socket) => socket.emit("close")],
  ["timeout", (socket) => socket.onTimeout()],
]) {
  test(`ClamAV streaming stops and fails closed on ${name} while waiting for drain`, async () => {
    const socket = new FakeClamSocket();
    const scan = new ClamAvMediaScanner(
      "clamav",
      3310,
      1_000,
      () => socket,
    ).scan(sampleBytes(CHUNK * 3), "image/png");
    socket.emit("connect");
    interrupt(socket);
    assert.deepEqual(await scan, { state: "ERROR", engine: "clamav" });
    assert.equal(socket.destroyed, true);
    const written = socket.writes.length;
    socket.drain();
    assert.equal(socket.writes.length, written);
    assert.equal(socket.ended, false);
  });
}

test("ClamAV streaming delivers identical bytes over a real socket", async () => {
  const bytes = sampleBytes(CHUNK * 40 + 7);
  const received = [];
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("data", (chunk) => received.push(chunk));
    socket.on("end", () => socket.end("stream: OK\0"));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const result = await new ClamAvMediaScanner(
      "127.0.0.1",
      server.address().port,
    ).scan(bytes, "image/png");
    assert.deepEqual(result, { state: "CLEAN", engine: "clamav" });
    assert.ok(Buffer.concat(received).equals(expectedInstream(bytes)));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const s3Config = {
  region: "us-east-1",
  bucket: "wasalx-media",
  accessKeyId: "key",
  secretAccessKey: "secret",
  environment: "test",
};

async function withFetch(replacement, run) {
  const original = globalThis.fetch;
  globalThis.fetch = replacement;
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
}

test("S3 PUT streams views of the caller's bytes and sends exactly that range with its length", async () => {
  const backing = sampleBytes(CHUNK * 3);
  const bytes = new Uint8Array(
    backing.buffer,
    backing.byteOffset + 100,
    CHUNK * 2 + 500,
  );
  const views = [];
  await withFetch(
    async (_url, init) => {
      for await (const chunk of init.body) views.push(chunk);
      return new Response(null, { status: 200 });
    },
    () =>
      new S3MediaStorage({
        ...s3Config,
        endpoint: "https://s3.example.test",
      }).put("tenant/object", bytes, { mime_type: "image/png" }),
  );
  assert.deepEqual(
    views.map(({ byteOffset, byteLength }) => [
      byteOffset - bytes.byteOffset,
      byteLength,
    ]),
    [
      [0, CHUNK],
      [CHUNK, CHUNK],
      [CHUNK * 2, 500],
    ],
  );
  assert.ok(
    views.every(({ buffer }) => buffer === bytes.buffer),
    "no chunk is a copy",
  );

  let stored;
  const server = createHttpServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    stored = { bytes: Buffer.concat(chunks), headers: request.headers };
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await new S3MediaStorage({
      ...s3Config,
      endpoint: `http://127.0.0.1:${server.address().port}`,
    }).put("tenant/object", bytes, { mime_type: "image/png" });
    assert.ok(stored.bytes.equals(bytes));
    assert.equal(stored.headers["content-length"], String(bytes.byteLength));
    assert.equal(stored.headers["transfer-encoding"], undefined);
    assert.equal(
      stored.headers["x-amz-content-sha256"],
      createHash("sha256").update(bytes).digest("hex"),
    );
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

function openResponse(status, cancelled, label, headers = {}) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
      cancel() {
        cancelled.push(label);
      },
    }),
    { status, headers },
  );
}

test("media requests cancel unread error bodies", async () => {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const metadata = {
    id: "media_1",
    messaging_product: "whatsapp",
    url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=media_1",
    mime_type: "image/png",
    sha256: createHash("sha256").update(png).digest("hex"),
    file_size: png.length,
  };
  const waha = () =>
    new WahaMediaDownloader("http://waha-gows:3000").download(
      { type: "image", url: "/api/files/proof", mimeType: "image/png" },
      "key",
      "session",
    );
  const meta = () =>
    new MetaMediaDownloader("v24.0").download(
      { type: "image", url: "meta-media://media_1", mimeType: "image/png" },
      "token",
      "15550001111",
    );
  const s3 = new S3MediaStorage({
    ...s3Config,
    endpoint: "https://s3.example.test",
  });
  const code = (expected) => (error) =>
    error instanceof MediaRuntimeError && error.code === expected;

  for (const status of [429, 500]) {
    for (const [label, operation, expected, responses] of [
      ["waha", waha, "WAHA_MEDIA_HTTP", []],
      ["meta lookup", meta, "META_MEDIA_LOOKUP_HTTP", []],
      [
        "meta download",
        meta,
        "META_MEDIA_HTTP",
        [() => Response.json(metadata)],
      ],
      [
        "s3 put",
        () => s3.put("tenant/object", png, {}),
        "MEDIA_STORAGE_HTTP",
        [],
      ],
      [
        "s3 get",
        () => s3.get("tenant/object", 100, "image/png"),
        "MEDIA_STORAGE_HTTP",
        [],
      ],
    ]) {
      const cancelled = [];
      const queue = [
        ...responses,
        () => openResponse(status, cancelled, label),
      ];
      await withFetch(
        async () => queue.shift()(),
        () => assert.rejects(operation, code(expected)),
      );
      assert.deepEqual(cancelled, [label], `${label} ${status}`);
    }
  }

  const cancelled = [];
  const queue = [
    () => openResponse(403, cancelled, "first lookup"),
    () => openResponse(401, cancelled, "second lookup"),
  ];
  await withFetch(
    async () => queue.shift()(),
    () => assert.rejects(meta, code("META_MEDIA_AUTH")),
  );
  assert.deepEqual(cancelled, ["first lookup", "second lookup"]);

  for (const [operation, expected, status, headers] of [
    [waha, "WAHA_MEDIA_REDIRECT", 302, { location: "/elsewhere" }],
    [waha, "WAHA_MEDIA_TYPE_MISMATCH", 200, { "content-type": "text/html" }],
    [meta, "META_MEDIA_REDIRECT", 302, { location: "/elsewhere" }],
    [meta, "META_MEDIA_METADATA", 200, { "content-type": "text/html" }],
  ]) {
    const rejected = [];
    await withFetch(
      async () => openResponse(status, rejected, expected, headers),
      () => assert.rejects(operation, code(expected)),
    );
    assert.deepEqual(rejected, [expected]);
  }
});

test("the WAHA probe releases every body it does not read, including a late one", async () => {
  for (const status of [429, 500]) {
    const cancelled = [];
    const result = await probeWahaWorker(
      "http://waha:3000",
      "key",
      5_000,
      async (url) => openResponse(status, cancelled, new URL(url).pathname),
    );
    assert.deepEqual(result, {
      healthy: false,
      errorCode: `WAHA_HEALTH_HTTP_${status}`,
    });
    await until(() => cancelled.length === 2, "both probe bodies cancelled");
    assert.deepEqual(cancelled.sort(), ["/api/server/status", "/health"]);
  }

  const cancelled = [];
  let late;
  let statusSignal;
  const result = await probeWahaWorker(
    "http://waha:3000",
    "key",
    5_000,
    (url, init) => {
      if (new URL(url).pathname === "/health")
        return Promise.reject(new Error("refused"));
      statusSignal = init.signal;
      return new Promise((resolve) => {
        late = resolve;
      });
    },
  );
  assert.deepEqual(result, {
    healthy: false,
    errorCode: "WAHA_HEALTH_NETWORK",
  });
  assert.equal(
    statusSignal.aborted,
    true,
    "the surviving request must not outlive its cleared deadline",
  );
  late(openResponse(200, cancelled, "late"));
  await until(() => cancelled.length === 1, "late body cancelled");
});

const worker = (name) => ({
  workerKey: name,
  engine: "GOWS",
  baseUrl: `http://${name}:3000/`,
  secretReference: `secret://platform/waha/${name}`,
  capacity: 100,
  rolloutMode: "STABLE",
  heartbeatTtlSeconds: 45,
});

/** Workers named hung-* hold their requests until release(); others answer at once. */
function monitorHarness(names, concurrency) {
  const probes = new Map(names.map((name) => [name, 0]));
  const reports = new Map(names.map((name) => [name, []]));
  const held = [];
  const load = { active: 0, peak: 0 };
  const monitor = new WahaWorkerMonitor(
    names.map(worker),
    {
      async report(config, result) {
        await turn();
        reports.get(config.workerKey).push(result);
        load.active -= 1;
      },
      async ready() {
        return true;
      },
      async close() {},
    },
    {
      async resolve(reference) {
        load.active += 1;
        load.peak = Math.max(load.peak, load.active);
        const name = reference.split("/").at(-1);
        probes.set(name, probes.get(name) + 1);
        return { apiKey: "key" };
      },
    },
    15_000,
    20_000,
    concurrency,
  );
  const fetcher = (url) => {
    const { hostname, pathname } = new URL(url);
    if (hostname.startsWith("hung-")) {
      return new Promise((_resolve, reject) =>
        held.push(() =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        ),
      );
    }
    return Promise.resolve(
      Response.json(
        pathname === "/health"
          ? { status: "ok" }
          : { startTimestamp: Date.now() - 1_000 },
      ),
    );
  };
  const reported = (prefix, count) =>
    names
      .filter((name) => name.startsWith(prefix))
      .every((name) => reports.get(name).length === count);
  return {
    monitor,
    probes,
    reports,
    load,
    fetcher,
    reported,
    release: () => held.splice(0).forEach((abort) => abort()),
  };
}

const names = (prefix, count) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

test("one hung WAHA worker never delays the heartbeats of ten healthy workers", async () => {
  const harness = monitorHarness(["hung-0", ...names("healthy", 10)], 4);
  await withFetch(harness.fetcher, async () => {
    const first = harness.monitor.tick();
    await until(
      () => harness.reported("healthy", 1),
      "healthy heartbeats on tick 1",
    );
    assert.equal(
      harness.monitor.ready(),
      false,
      "the hung worker has no durable observation yet",
    );
    await harness.monitor.tick();
    assert.equal(
      harness.reported("healthy", 2),
      true,
      "healthy heartbeats on tick 2",
    );
    assert.equal(
      harness.probes.get("hung-0"),
      1,
      "the hung worker is not probed twice at once",
    );
    assert.equal(harness.reports.get("hung-0").length, 0);
    harness.release();
    await first;
    assert.deepEqual(harness.reports.get("hung-0"), [
      { healthy: false, errorCode: "WAHA_HEALTH_TIMEOUT" },
    ]);
    assert.equal(harness.monitor.ready(), true);
    assert.ok(harness.load.peak <= 4, `peak ${harness.load.peak}`);
  });
});

test("as many hung WAHA workers as slots still leave slots for the healthy ones", async () => {
  const harness = monitorHarness(
    [...names("hung", 4), ...names("healthy", 10)],
    4,
  );
  await withFetch(harness.fetcher, async () => {
    const first = harness.monitor.tick();
    await until(
      () => harness.load.active === 4,
      "every slot taken by a hung worker",
    );
    harness.release();
    await first;
    const second = harness.monitor.tick();
    await until(
      () => harness.reported("healthy", 2),
      "healthy heartbeats while known-slow workers hang",
    );
    assert.equal(harness.reported("hung", 1), true);
    assert.equal(harness.load.active, 2, "slow workers hold half of the slots");
    harness.release();
    await until(
      () => harness.load.active === 2 && harness.probes.get("hung-3") === 2,
      "the remaining slow workers start",
    );
    harness.release();
    await second;
    assert.equal(harness.reported("hung", 2), true);
    assert.equal(harness.load.peak, 4);
  });
});

test("WAHA monitor concurrency is clamped, and stopping drops work that has not started", async () => {
  for (const [requested, peak] of [
    [0, 1],
    [1, 1],
    [8, 8],
    [1_000, 25],
  ]) {
    const harness = monitorHarness(names("healthy", 40), requested);
    await withFetch(harness.fetcher, () => harness.monitor.tick());
    assert.equal(harness.reported("healthy", 1), true);
    assert.equal(harness.load.peak, peak);
  }
  assert.throws(
    () => monitorHarness(["healthy-0"], Number.NaN),
    /concurrency is invalid/u,
  );

  const harness = monitorHarness(names("hung", 3), 1);
  await withFetch(harness.fetcher, async () => {
    const tick = harness.monitor.tick();
    await until(() => harness.load.active === 1, "first probe running");
    harness.monitor.stop();
    harness.release();
    await tick;
    assert.deepEqual([...harness.probes.values()], [1, 0, 0]);
  });
});

test("bot actions use the bounded keep-alive agent and still refuse private addresses", async () => {
  assert.notEqual(botActionAgent, https.globalAgent);
  assert.equal(botActionAgent.maxSockets, 16);
  assert.equal(botActionAgent.maxTotalSockets, 128);
  assert.equal(botActionAgent.keepAlive, true);
  assert.equal(botActionAgent.keepAliveMsecs, 15_000);
  assert.equal(
    botActionAgent.options.timeout,
    https.globalAgent.options.timeout,
    "idle sockets expire as before",
  );

  const requests = [];
  const patched = mock.method(https, "request", (_url, options) => {
    requests.push(options);
    throw new Error("stopped before the network");
  });
  syncBuiltinESMExports();
  try {
    const send = (address) =>
      safeHttpsRequest(
        new URL("https://api.example.com/action"),
        "GET",
        {},
        undefined,
        5_000,
        1_024,
        {
          lookup: async () => [{ address, family: 4 }],
        },
      );
    for (const address of ["127.0.0.1", "10.0.0.8", "169.254.169.254"]) {
      await assert.rejects(
        send(address),
        /did not resolve to public addresses/u,
      );
    }
    assert.equal(requests.length, 0);
    await assert.rejects(send("8.8.8.8"), /stopped before the network/u);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].agent, botActionAgent);
    let pinned;
    requests[0].lookup("api.example.com", {}, (_error, address) => {
      pinned = address;
    });
    assert.equal(pinned, "8.8.8.8");
  } finally {
    patched.mock.restore();
    syncBuiltinESMExports();
  }
});
