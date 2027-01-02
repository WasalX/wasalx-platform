import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { mock } from "node:test";
import { createTelegramAdapter } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import { mockPoolDispatcher } from "./helpers/x-mock-dispatcher.mjs";

const tenantId = "00000000-0000-4000-8000-000000000001";
const connectionId = "00000000-0000-4000-8000-000000000002";
const secretReference = `secret://${tenantId}/connections/${connectionId}/telegram/${connectionId}`;
const binding = { tenantId, connectionId, botId: "123", secretReference };
const accessToken = "123:fixture-token";
const chatId = "-100123";
const message = {
  id: "message-a",
  conversationId: "conversation-a",
  provider: "telegram",
  externalId: "pending",
  sender: { type: "EXTERNAL_ID", value: "123" },
  recipients: [{ type: "EXTERNAL_ID", value: chatId }],
  direction: "OUTBOUND",
  sentAt: "2026-01-01T12:34:56.000Z",
  type: "MEDIA",
};
const photo = {
  type: "IMAGE",
  fileName: "صورة.png",
  mimeType: "image/png",
  sizeBytes: 8,
};
const document = {
  type: "DOCUMENT",
  fileName: "private-fixture.pdf",
  mimeType: "application/pdf",
  sizeBytes: 8,
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function record(item = photo) {
  const content = item === photo ? "89504e470d0a1a0a" : "255044462d312e35";
  const bytes = Buffer.from("aa" + content + "bb", "hex").subarray(1, -1);
  return {
    tenantId,
    connectionId,
    conversationId: message.conversationId,
    messageId: message.id,
    chatId,
    attachmentIndex: 0,
    fileName: item.fileName,
    mimeType: item.mimeType,
    sizeBytes: item.sizeBytes,
    bytes,
    sha256: digest(bytes),
    scanState: "CLEAN",
  };
}
const success = () => Response.json({ ok: true, result: { message_id: 42 } });
function fixture({
  source = record(),
  load = async () => source,
  ...deps
} = {}) {
  const lock = new AbortController();
  const read = mock.fn(load);
  const fetchImpl = mock.fn(success);
  const resolveRoutingCredential = mock.fn(async () => ({
    accessToken,
    hmacKey: "s".repeat(43),
  }));
  const adapter = createTelegramAdapter(binding, {
    outboundUpload: { signal: lock.signal, load: read },
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    resolveRoutingCredential,
    fetchImpl,
    ...deps,
  });
  const send = (item = photo, extra = {}) =>
    adapter.sendCanonicalMessage({
      ...message,
      mediaAttachments: [item],
      ...extra,
    });
  return { send, lock, read, fetchImpl, resolveRoutingCredential };
}

for (const [item, field, method] of [
  [photo, "photo", "sendPhoto"],
  [document, "document", "sendDocument"],
]) {
  test(`Telegram ${method} serializes exactly the approved view and canonical fields`, async () => {
    const source = { ...record(item), threadExternalId: "7" };
    const expected = Buffer.from(source.bytes);
    const { read, send, fetchImpl } = fixture({
      source,
      resolveDns: async () => {
        source.bytes.fill(0);
        return [{ address: "1.1.1.1", family: 4 }];
      },
    });
    const extra = {
      text: "  مرفق  ",
      threadExternalId: "7",
      replyToExternalId: "9",
      interactive: { options: [{ id: "1", label: "نعم" }] },
      metadata: { mediaObjectId: "untrusted-key" },
    };
    const sent = await send(item, extra);
    assert.deepEqual(sent, {
      ...message,
      ...extra,
      mediaAttachments: [item],
      externalId: "42",
    });
    assert.equal(read.mock.callCount(), 1);
    const args = read.mock.calls[0].arguments;
    assert.equal(args.length, 1);
    assert(args[0] instanceof AbortSignal);
    assert.equal(fetchImpl.mock.callCount(), 1);
    const [url, init] = fetchImpl.mock.calls[0].arguments;
    assert.equal(
      url.href,
      `https://api.telegram.org/bot${accessToken}/${method}`,
    );
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert(init.dispatcher);
    assert(init.signal instanceof AbortSignal);
    const request = new Request(url, init);
    assert.match(
      request.headers.get("content-type"),
      /^multipart\/form-data; boundary=.+/,
    );
    const form = await request.formData();
    assert.deepEqual(
      [...form.keys()].sort(),
      [
        "caption",
        "chat_id",
        "message_thread_id",
        "reply_markup",
        "reply_parameters",
        field,
      ].sort(),
    );
    assert.equal(form.get("chat_id"), chatId);
    assert.equal(form.get("caption"), extra.text);
    assert.equal(form.get("message_thread_id"), "7");
    assert.deepEqual(JSON.parse(form.get("reply_parameters")), {
      message_id: 9,
    });
    assert.deepEqual(JSON.parse(form.get("reply_markup")), {
      inline_keyboard: [[{ text: "نعم", callback_data: "1" }]],
    });
    const file = form.get(field);
    assert.equal(file.name, item.fileName);
    assert.equal(file.type, item.mimeType);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), expected);
  });
}

const denied = { outcomeKnown: true, retryable: false };
test("uploads are opt-in per dispatch and reject mixed, unsafe and unsupported requests before loading", async () => {
  const closed = fixture({ outboundUpload: undefined });
  await assert.rejects(closed.send(), denied);
  assert.equal(closed.fetchImpl.mock.callCount(), 0);
  const { send, read, fetchImpl, resolveRoutingCredential } = fixture();
  for (const change of [
    { type: "AUDIO" },
    { type: "FILE" },
    { providerMediaId: "telegram-id" },
    { url: "https://example.test/x" },
    { metadata: { mediaObjectId: "other-tenant" } },
    { metadata: { url: "https://example.test/x" } },
    { mimeType: "application/pdf" },
    { mimeType: "image/png; charset=utf8" },
    { mimeType: "image/gif" },
    { mimeType: undefined },
    { sizeBytes: undefined },
    { sizeBytes: 0 },
    { sizeBytes: 10_000_001 },
    ...[
      undefined,
      ".",
      "../file",
      "C:\\file",
      'a"b',
      "a\r\nb",
      "a\u202eb",
      "a".repeat(121),
    ].map((fileName) => ({ fileName })),
  ])
    await assert.rejects(send({ ...photo, ...change }), denied);
  for (const change of [
    { mimeType: "application/unknown" },
    { mimeType: "image/png" },
    { sizeBytes: 25_000_001 },
  ])
    await assert.rejects(send({ ...document, ...change }), denied);
  for (const extra of [
    { metadata: { tenantId: connectionId } },
    { metadata: { connectionId: tenantId } },
    { mediaAttachments: [photo, { ...document, providerMediaId: "id" }] },
    { text: "x".repeat(1025) },
    { threadExternalId: "-1" },
  ])
    await assert.rejects(send(photo, extra), denied);
  for (const spy of [read, fetchImpl, resolveRoutingCredential])
    assert.equal(spy.mock.callCount(), 0);
});

test("the worker proof must match this route, destination, message, attachment and CLEAN contents", async () => {
  const other = record(document);
  for (const change of [
    { tenantId: connectionId },
    { connectionId: tenantId },
    { conversationId: "other" },
    { chatId: "777" },
    { threadExternalId: "8" },
    { messageId: "other" },
    { attachmentIndex: 1 },
    { scanState: "STAGING" },
    { fileName: other.fileName },
    { mimeType: other.mimeType },
    { sizeBytes: 9 },
    { bytes: new Uint8Array(9) },
    { bytes: "not bytes" },
    { sha256: other.sha256 },
    { bytes: other.bytes, sha256: other.sha256 },
    { providerMediaId: "existing" },
    { url: "https://example.test/other" },
  ]) {
    const { send, fetchImpl, resolveRoutingCredential } = fixture({
      source: { ...record(), ...change },
    });
    await assert.rejects(send(), {
      ...denied,
      code: "TELEGRAM_UPLOAD_UNVERIFIED",
    });
    assert.equal(fetchImpl.mock.callCount(), 0);
    assert.equal(resolveRoutingCredential.mock.callCount(), 0);
  }
});

test("no multipart replay on native fetch HTTP 421", async (t) => {
  const { calls, reply } = mockPoolDispatcher(
    t,
    "telegram-api",
    "https://api.telegram.org",
  );
  const path = `/bot${accessToken}/sendPhoto`;
  reply(path, 421, { ok: false });
  await assert.rejects(fixture({ fetchImpl: fetch }).send(), {
    retryable: false,
    outcomeKnown: false,
  });
  assert.deepEqual(calls, [["POST", path]]);
});

test("Telegram upload failures redact storage, provider and abort diagnostics and never retry", async () => {
  const detail = accessToken + " " + document.fileName;
  const fail = () => {
    throw new Error(detail);
  };
  const check = (known) => (error) => {
    assert.equal(error.retryable, false);
    assert.equal(error.outcomeKnown, known);
    assert.doesNotMatch(
      error.stack + JSON.stringify(error),
      /fixture-token|private-fixture/,
    );
    return true;
  };
  const missing = fixture({ load: fail });
  await assert.rejects(missing.send(document), check(true));
  assert.equal(missing.fetchImpl.mock.callCount(), 0);
  for (const [respond, known] of [
    [fail, false],
    [() => new Response(detail), false],
    [() => Response.json({ ok: true, result: { message_id: 0 } }), false],
    [() => Response.json({ ok: true, result: {} }), false],
    [
      () =>
        Response.json({
          ok: true,
          error_code: 400,
          result: { message_id: 42 },
        }),
      false,
    ],
    [
      () =>
        Response.json(
          { ok: false, result: { message_id: 42 } },
          { status: 400 },
        ),
      false,
    ],
    [
      () => new Response(null, { headers: { "content-length": "2000001" } }),
      false,
    ],
    ...[400, 408, 503].map((status) => [
      () => Response.json({ ok: false, description: detail }, { status }),
      status === 400,
    ]),
  ]) {
    const fetchImpl = mock.fn(respond);
    const { send } = fixture({ source: record(document), fetchImpl });
    await assert.rejects(send(document), check(known));
    assert.equal(fetchImpl.mock.callCount(), 1);
  }
});

test("an expired lock or read timeout cannot resume a send on a late result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const phase of ["before", "loading", "timeout"]) {
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const { send, lock, read, fetchImpl } = fixture({
      timeoutMs: 1000,
      load(signal) {
        started.resolve(signal);
        return pending.promise;
      },
    });
    if (phase === "before") lock.abort();
    const sent = send();
    if (phase !== "before") {
      const signal = await started.promise;
      if (phase === "loading") lock.abort(new Error(accessToken));
      else t.mock.timers.tick(1000);
      assert(signal.aborted);
    }
    await assert.rejects(sent, denied);
    pending.resolve(record());
    await pending.promise;
    assert.equal(read.mock.callCount(), phase === "before" ? 0 : 1);
    assert.equal(fetchImpl.mock.callCount(), 0);
  }
});

test("losing the lock during credential resolution prevents the upload", async () => {
  const { lock, fetchImpl, send } = fixture({
    async resolveRoutingCredential() {
      lock.abort(new Error(accessToken));
      return { accessToken, hmacKey: "s".repeat(43) };
    },
  });
  await assert.rejects(send(), denied);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

for (const phase of ["abort", "timeout"]) {
  test(`multipart ${phase} cancels a stalled body and leaves an unknown outcome`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = Promise.withResolvers();
    const cancelled = mock.fn();
    const fetchImpl = mock.fn(
      async (_, init) =>
        new Response(
          new ReadableStream(
            {
              pull() {
                started.resolve(init.signal);
              },
              cancel: cancelled,
            },
            { highWaterMark: 0 },
          ),
        ),
    );
    const { lock, send } = fixture({ fetchImpl, timeoutMs: 1000 });
    const sent = send();
    const signal = await started.promise;
    if (phase === "abort") lock.abort(new Error(accessToken));
    else t.mock.timers.tick(1000);
    await assert.rejects(sent, {
      retryable: false,
      outcomeKnown: false,
      code: "TELEGRAM_NETWORK",
    });
    assert(signal.aborted);
    assert.equal(cancelled.mock.callCount(), 1);
    assert.equal(fetchImpl.mock.callCount(), 1);
  });
}
