import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { TenantDrainService } from "../services/control-api/dist/tenant-drain.service.js";
import { sendWebChatUpload } from "../services/control-api/dist/web-chat-upload-worker.js";
import {
  MediaService,
  MediaUploadAdmission,
  WEB_CHAT_UPLOAD,
} from "../services/connector-worker/dist/packages/core/src/media.js";
import {
  signServiceJwt,
  verifyServiceJwt,
} from "../services/connector-worker/dist/packages/core/src/service-auth.js";
import { ConnectionOperationRepository } from "../services/connector-worker/dist/services/connector-worker/src/connection-operation-repository.js";
import { handleWebChatUpload } from "../services/connector-worker/dist/services/connector-worker/src/web-chat-upload-http.js";

const secret = randomUUID();
const drain = Object.assign(Object.create(TenantDrainService.prototype), {
  secret: new TextEncoder().encode(secret),
});
const tenantId = randomUUID();
const id = randomUUID();
const bytes = Buffer.from("%PDF-synthetic");
const input = { tenantId, id, bytes };
const clock = 1_900_000_000_000;
const base = "https://worker.invalid";

function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: clock });
  const previous = process.env.CONNECTOR_WORKER_INTERNAL_URL;
  process.env.CONNECTOR_WORKER_INTERNAL_URL = base;
  t.after(() => {
    if (previous === undefined)
      delete process.env.CONNECTOR_WORKER_INTERNAL_URL;
    else process.env.CONNECTOR_WORKER_INTERNAL_URL = previous;
  });
}

async function request() {
  const token = await drain.issueWebChatUploadToken(tenantId, id, bytes.length);
  return {
    method: "PUT",
    url: WEB_CHAT_UPLOAD.path + id,
    headers: {
      authorization: "Bearer " + token,
      "x-tenant-id": tenantId,
      "content-type": "application/octet-stream",
      "content-length": String(bytes.length),
    },
    reads: 0,
    async *[Symbol.asyncIterator]() {
      this.reads++;
      yield bytes;
    },
    pause() {},
    destroy() {
      this.destroyed = true;
    },
  };
}

async function dispatch(
  req,
  store,
  admission = new MediaUploadAdmission(2, 1),
) {
  const res = {
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      return this;
    },
    end(callback) {
      if (typeof callback === "function") callback();
      else this.body = callback;
    },
  };
  await handleWebChatUpload(req, res, secret, admission, store);
  assert.equal(res.headers["cache-control"], "no-store");
  assert.equal(res.body, undefined);
  if (res.status !== 204) {
    assert.equal(res.headers.connection, "close");
    assert.equal(req.destroyed, true);
  }
  return res.status;
}

test("reject mismatched, expired or cross-purpose credentials before admission or body reads", async (t) => {
  setup(t);
  const original = await request();
  const token = original.headers.authorization.slice(7);
  const claims = await verifyServiceJwt(token, secret, {
    audience: "wasalx-connector-worker",
    issuer: "wasalx-control",
    tenantId,
  });
  assert.equal(claims.exp - claims.iat, 120);
  assert.equal(claims.scope, "web-chat:upload");
  assert.equal(claims.instance_id, id);
  assert.equal(claims.byte_size, bytes.length);
  await assert.rejects(
    verifyServiceJwt(token, secret, {
      audience: claims.aud,
      issuer: claims.iss,
      scope: "media:upload",
      tenantId,
    }),
  );
  const patches = [
    { scope: "media:upload" },
    { scope: claims.scope + " media:upload" },
    { sub: "bot-media-upload" },
    { instance_id: randomUUID() },
    { tenant_id: randomUUID() },
    { aud: "wasalx-control" },
    { iss: "wasalx-portal" },
    { exp: claims.iat + 121 },
    { byte_size: undefined },
  ];
  const admission = new MediaUploadAdmission(1);
  const release = admission.tryAcquire(tenantId);
  const denied = async (req) => {
    assert.equal(await dispatch(req, assert.fail, admission), 401);
    assert.equal(req.reads, 0);
  };
  for (const patch of patches) {
    const req = await request();
    req.headers.authorization =
      "Bearer " + (await signServiceJwt({ ...claims, ...patch }, secret));
    await denied(req);
  }
  for (const authorization of [
    undefined,
    token,
    "Bearer " + (await drain.issueMediaUploadToken(tenantId, id)),
  ]) {
    const req = await request();
    req.headers.authorization = authorization;
    await denied(req);
  }
  const other = await request();
  other.headers["x-tenant-id"] = randomUUID();
  await denied(other);
  const wrongGrant = await request();
  wrongGrant.url = WEB_CHAT_UPLOAD.path + randomUUID();
  await denied(wrongGrant);
  t.mock.timers.tick(120_000);
  await denied(original);
  release();
});

test("read only admitted fixed-length bodies within one deadline and release slots on failures", async (t) => {
  setup(t);
  const admission = new MediaUploadAdmission(2, 1);
  const store = t.mock.fn(async () => {});
  const wrongMethod = await request();
  wrongMethod.method = "GET";
  assert.equal(await dispatch(wrongMethod, store, admission), 405);
  const disabled = await request();
  assert.equal(await dispatch(disabled, undefined, admission), 503);
  assert.equal(disabled.reads, 0);
  for (const [header, value] of [
    ["content-length", undefined],
    ["content-length", "1"],
    ["transfer-encoding", "chunked"],
    ["content-encoding", "gzip"],
    ["content-type", "text/plain"],
  ]) {
    const req = await request();
    req.headers[header] = value;
    assert.equal(await dispatch(req, store, admission), 400);
    assert.equal(req.reads, 0);
  }
  for (const size of [0, WEB_CHAT_UPLOAD.maximumBytes + 1]) {
    const req = await request();
    req.headers.authorization =
      "Bearer " + (await drain.issueWebChatUploadToken(tenantId, id, size));
    req.headers["content-length"] = String(size);
    assert.equal(await dispatch(req, store, admission), 400);
    assert.equal(req.reads, 0);
  }
  for (const body of [bytes.subarray(1), Buffer.concat([bytes, bytes])]) {
    const req = await request();
    req[Symbol.asyncIterator] = async function* () {
      yield body;
    };
    assert.equal(await dispatch(req, store, admission), 400);
  }
  const release = admission.tryAcquire(tenantId);
  const busy = await request();
  assert.equal(await dispatch(busy, store, admission), 429);
  assert.equal(busy.reads, 0);
  release();
  const others = [
    admission.tryAcquire(randomUUID()),
    admission.tryAcquire(randomUUID()),
  ];
  assert.equal(await dispatch(await request(), store, admission), 429);
  for (const releaseOther of others) releaseOther();
  const stalled = await request();
  const started = Promise.withResolvers();
  stalled[Symbol.asyncIterator] = async function* () {
    t.mock.timers.tick(20_000);
    yield bytes.subarray(0, 2);
    started.resolve();
    await new Promise(() => {});
  };
  const pending = dispatch(stalled, store, admission);
  await started.promise;
  t.mock.timers.tick(10_000);
  assert.equal(await pending, 408);
  assert.equal(store.mock.callCount(), 0);
  assert.equal(await dispatch(await request(), store, admission), 204);
  assert.equal(store.mock.callCount(), 1);
});

function pipeline() {
  const events = [];
  const state = { ready: false, held: false, scan: "CLEAN", events };
  const client = {
    getTransactionStatus: () => "T",
    async query(sql, values) {
      if (sql.includes("set_config")) {
        events.push(["tenant", ...values]);
      } else if (sql.includes("pg_advisory")) {
        events.push(["lock", ...values]);
      } else if (sql.includes("FOR UPDATE")) {
        events.push(["read", ...values]);
        return {
          rows:
            state.held &&
            sql.includes("privacy_jobs") &&
            sql.includes("job_type='DELETE'")
              ? []
              : [{ mime: "application/pdf", days: 2, ready: state.ready }],
        };
      } else if (sql.includes("UPDATE web_chat_uploads")) {
        events.push("bind");
        state.ready = true;
        return { rowCount: 1 };
      } else if (sql.includes("INSERT INTO audit_events")) {
        events.push("audit");
      } else events.push(sql);
    },
    release() {
      events.push("release");
    },
  };
  const repository = new ConnectionOperationRepository({
    connect: async () => client,
  });
  const media = new MediaService(
    {
      scan: async () => {
        events.push("scan");
        return { state: state.scan, engine: "synthetic" };
      },
    },
    {
      put: async () => {
        events.push("put");
        if (state.storageFailure) throw new Error("private object key");
      },
      signedUrl: assert.fail,
    },
    {
      findByHash: async () => null,
      reserve: async (record) => ({ ...record, scanState: "STAGING" }),
      promote: async (record) => {
        events.push("promote");
        return record;
      },
    },
  );
  state.store = (upload) => repository.storeWebChatUpload(media, upload);
  return state;
}

test("send exact reserved bytes through a tenant transaction, replay once, then deny on deletion", async (t) => {
  setup(t);
  const p = pipeline();
  const calls = [];
  const timeout = t.mock.method(AbortSignal, "timeout");
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([url, init]);
    const req = await request();
    Object.assign(req, {
      method: init.method,
      url: url.pathname,
      headers: init.headers,
    });
    req[Symbol.asyncIterator] = async function* () {
      yield new Uint8Array(init.body);
    };
    const status = await dispatch(req, p.store);
    return new Response(null, { status });
  });
  await sendWebChatUpload(drain, input);
  const [url, init] = calls[0];
  assert.equal(url.href, base + "/internal/web-chat-uploads/" + id);
  assert.equal(init.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(timeout.mock.calls[0].arguments, [120_000]);
  assert.deepEqual(Buffer.from(init.body), bytes);
  const prefix = [
    "BEGIN",
    ["tenant", tenantId],
    ["lock", "privacy:" + tenantId],
    [
      "read",
      tenantId,
      id,
      createHash("sha256").update(bytes).digest("hex"),
      bytes.length,
    ],
  ];
  assert.deepEqual(p.events.splice(0), [
    ...prefix,
    "scan",
    "put",
    "promote",
    "bind",
    "audit",
    "COMMIT",
    "release",
  ]);
  await sendWebChatUpload(drain, input);
  assert.deepEqual(p.events.splice(0), [...prefix, "COMMIT", "release"]);
  p.held = true;
  await assert.rejects(sendWebChatUpload(drain, input), { status: 503 });
  assert.deepEqual(p.events, [...prefix, "ROLLBACK", "release"]);
  assert.equal(calls.length, 3);
});

test("reject malware and roll back scanner or storage failures without exposing details", async (t) => {
  setup(t);
  for (const [scan, expected] of [
    ["INFECTED", 422],
    ["ERROR", 503],
    ["CLEAN", 503],
  ]) {
    const p = pipeline();
    p.scan = scan;
    p.storageFailure = true;
    assert.equal(await dispatch(await request(), p.store), expected);
    assert.deepEqual(p.events.slice(4), [
      "scan",
      ...(scan === "CLEAN" ? ["put"] : []),
      "ROLLBACK",
      "release",
    ]);
  }
});

test("sender limits concurrency, rejects redirects and unexpected success, and sanitizes failures", async (t) => {
  setup(t);
  const started = Promise.withResolvers();
  const pending = Promise.withResolvers();
  const fetch = t.mock.method(globalThis, "fetch", () => {
    started.resolve();
    return pending.promise;
  });
  const first = sendWebChatUpload(drain, input);
  await started.promise;
  await assert.rejects(sendWebChatUpload(drain, input), { status: 429 });
  pending.reject(new Error("sensitive transport details"));
  await assert.rejects(first, { status: 503, message: "Upload unavailable" });
  for (const status of [200, 302, 401, 422, 429, 500]) {
    fetch.mock.mockImplementation(() => new Response("private", { status }));
    await assert.rejects(sendWebChatUpload(drain, input), (error) => {
      assert.equal(error.status, [422, 429].includes(status) ? status : 503);
      assert.doesNotMatch(JSON.stringify(error), /private/);
      return true;
    });
  }
  delete process.env.CONNECTOR_WORKER_INTERNAL_URL;
  await assert.rejects(sendWebChatUpload(drain, input), { status: 503 });
  await assert.rejects(sendWebChatUpload(drain, { ...input, id: "../bad" }), {
    status: 422,
  });
  assert.equal(fetch.mock.callCount(), 7);
});
