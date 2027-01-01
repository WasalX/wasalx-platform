import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createChat, type ChatEvent } from "../app/web-chat/chat.ts";
import { createHttpChatTransport } from "../app/web-chat/http.ts";
import { MEDIA_LIMITS } from "../packages/core/src/media.ts";

const config = { apiOrigin: "https://api.example.test", widgetId: "support" };
const base = config.apiOrigin + "/v1/web-chat/widgets/support";
const visitor = {
  name: "Visitor",
  email: "test@example.test",
  requestId: "ce5c3fbe-ab78-4216-98b2-b5a320bc3eb0",
};
const now = 1_800_000_000;
const issued = { token: "a".repeat(64), expiresAt: now + 300 };
const proof = {
  visitorId: "example",
  issuedAt: now,
  expiresAt: now + 120,
  nonce: "n".repeat(22),
  signature: "b".repeat(64),
};
const reply = { type: "reply", id: "one", text: "أهلاً" };
const offline = { type: "connection", connected: false };
const online = { type: "connection", connected: true };
const message = { requestId: "send", text: "Hello" };

function network(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const requests: Request[] = [];
  const responses: (Response | Error | Promise<Response>)[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string, init: RequestInit) => {
      requests.push(new Request(input, init));
      const response = responses.shift();
      if (response instanceof Error) throw response;
      assert.ok(response);
      return response;
    },
  );
  return { requests, responses, lifetime, signal: lifetime.signal };
}

function stream() {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    source,
    cancelled: () => cancelled,
    response: new Response(body, {
      headers: { "Content-Type": "text/event-stream; charset=UTF-8" },
    }),
  };
}

function checkRequest(request: Request, path: string) {
  assert.equal(request.url, base + path);
  assert.equal(request.method, path === "/events" ? "GET" : "POST");
  assert.equal(request.redirect, "error");
  assert.equal(request.credentials, "omit");
  assert.equal(request.referrerPolicy, "no-referrer");
  assert.equal(request.cache, "no-store");
  assert.equal(
    request.headers.get("Authorization"),
    path === "/sessions" ? null : "Bearer " + issued.token,
  );
  assert.equal(
    request.headers.get("Accept"),
    path === "/events" ? "text/event-stream" : "application/json",
  );
}

test("manual session retry keeps the pre-chat key and obtains a fresh scoped proof", async (t) => {
  const { requests, responses, signal } = network(t);
  const proofs = [proof, { ...proof, nonce: "u".repeat(22) }];
  let calls = 0;
  const transport = createHttpChatTransport({
    ...config,
    proof: async () => ({ ...proofs[calls++], privateField: true }),
  });
  assert.notEqual(transport.scope, createHttpChatTransport(config).scope);
  responses.push(
    new Error("private diagnostics"),
    Response.json(issued, { status: 201 }),
  );
  await assert.rejects(transport.start(visitor, signal), {
    message: "Web chat request failed",
  });
  assert.equal(requests.length, 1);
  const session = await transport.start(visitor, signal);
  assert.equal(session.upload, undefined);
  assert.equal(calls, 2);
  assert.equal(requests.length, 2);
  for (const [index, request] of requests.entries()) {
    checkRequest(request, "/sessions");
    assert.equal(request.headers.get("Content-Type"), "application/json");
    assert.deepEqual(await request.json(), {
      requestId: visitor.requestId,
      visitor: { name: visitor.name, email: visitor.email },
      proof: proofs[index],
    });
  }
  await assert.rejects(
    session.send({ ...message, attachmentId: "unknown" }, signal),
  );
  assert.equal(requests.length, 2);
});

test("reject invalid scope, visitor, or proof before sending anything", async (t) => {
  const { requests, signal } = network(t);
  for (const apiOrigin of [
    "http://example.test",
    "https://example.test/",
    "https://user@example.test",
    "https://example.test?x",
    "https://example.test#x",
    "https://example.test/..",
  ]) {
    assert.throws(() => createHttpChatTransport({ ...config, apiOrigin }));
  }
  for (const widgetId of ["", "..", "x/y", "%2f", "a".repeat(129)]) {
    assert.throws(() => createHttpChatTransport({ ...config, widgetId }));
  }
  const transport = createHttpChatTransport(config);
  for (const invalid of [
    { name: " " },
    { name: "a".repeat(129) },
    { email: "a@b\n" },
    { name: "test\u202e" },
    { email: "a@-bad" },
    { requestId: "not-a-uuid" },
  ]) {
    await assert.rejects(transport.start({ ...visitor, ...invalid }, signal));
  }
  for (const invalid of [
    { signature: "x" },
    { nonce: "x" },
    { visitorId: "." },
    { expiresAt: now },
    { expiresAt: now + 301 },
  ]) {
    await assert.rejects(
      createHttpChatTransport({
        ...config,
        proof: async () => ({ ...proof, ...invalid }),
      }).start(visitor, signal),
    );
  }
  assert.equal(requests.length, 0);
});

test("abort and timeout stop even a proof callback ignoring cancellation", async (t) => {
  const { requests, signal, lifetime } = network(t);
  for (const abort of [false, true]) {
    const pending = Promise.withResolvers<typeof proof>();
    const start = createHttpChatTransport({
      ...config,
      proof: () => pending.promise,
    }).start(visitor, signal);
    if (abort) lifetime.abort();
    else t.mock.timers.tick(30_000);
    await assert.rejects(start);
    pending.resolve(proof);
    await setImmediate();
  }
  assert.equal(requests.length, 0);
});

test("visitor limits apply before fetching a proof or opening a session", async (t) => {
  const { requests, responses, signal } = network(t);
  const sign = t.mock.fn(async () => proof);
  const transport = createHttpChatTransport({ ...config, proof: sign });
  const name = "ن".repeat(128);
  const email =
    "a".repeat(60) + "@" + ("b".repeat(62) + ".").repeat(3) + "test";
  assert.equal(email.length, 254);
  await assert.rejects(
    transport.start({ ...visitor, name: name + "ن" }, signal),
  );
  await assert.rejects(
    transport.start({ ...visitor, email: "x" + email }, signal),
  );
  assert.equal(sign.mock.callCount(), 0);
  assert.equal(requests.length, 0);
  responses.push(Response.json(issued));
  await transport.start({ ...visitor, name, email }, signal);
  assert.equal(sign.mock.callCount(), 1);
  assert.deepEqual(
    ((await requests[0].json()) as { visitor: unknown }).visitor,
    { name, email },
  );
});

test("bounded JSON and strict token/Unix expiry checks fail closed", async (t) => {
  const { responses, signal } = network(t);
  const transport = createHttpChatTransport(config);
  for (const response of [
    Response.json({ ...issued, token: "bad\r\nheader" }),
    Response.json({ ...issued, expiresAt: now }),
    Response.json({ ...issued, expiresAt: now + 86_401 }),
    Response.json({ ...issued, expiresAt: now + 1.5 }),
    Response.json({ ...issued, extra: " ".repeat(4096) }),
    new Response(JSON.stringify(issued)),
    Response.json(issued, { status: 403 }),
    Response.json(issued, { status: 302 }),
  ]) {
    responses.push(response);
    await assert.rejects(transport.start(visitor, signal));
  }
});

test("scoped upload and manual retry send original bytes once and require a matching acceptance", async (t) => {
  const { requests, responses } = network(t);
  const events = stream();
  responses.push(
    Response.json(issued),
    events.response,
    Response.json({ id: "upload" }),
    Response.json({ accepted: true, messageId: "different" }),
  );
  const chat = createChat(
    createHttpChatTransport({ ...config, attachments: true }),
  );
  t.after(chat.close);
  await chat.start({ name: visitor.name });
  await setImmediate();
  const start = (await requests[0].json()) as { requestId: string };
  assert.match(start.requestId, /^[a-f0-9-]{36}$/u);
  assert.deepEqual(start, {
    requestId: start.requestId,
    visitor: { name: visitor.name },
  });
  assert.equal(
    chat.send("", new File(["sample"], "private.png", { type: "image/png" })),
    true,
  );
  await setImmediate();
  const row = chat.snapshot().messages[0];
  assert.ok(row.type === "outgoing");
  assert.equal(row.status, "unconfirmed");
  assert.equal(requests.length, 4);
  checkRequest(requests[2], "/attachments");
  assert.equal(requests[2].headers.get("Idempotency-Key"), row.id);
  assert.equal(requests[2].headers.get("Content-Type"), "image/png");
  assert.equal(requests[2].headers.has("Content-Disposition"), false);
  assert.equal(await requests[2].text(), "sample");
  responses.push(
    Response.json({ accepted: true, messageId: row.id }, { status: 202 }),
  );
  await Promise.all([chat.retry(row.id), chat.retry(row.id)]);
  assert.equal(requests.length, 5);
  assert.deepEqual(chat.snapshot().messages, [{ ...row, status: "sent" }]);
  for (const request of requests.slice(3)) {
    checkRequest(request, "/messages");
    assert.deepEqual(await request.json(), {
      messageId: row.id,
      mediaIds: ["upload"],
    });
  }
  chat.close();
  assert.equal(events.cancelled(), true);
});

test("reject unsupported uploads, invalid IDs, invalid text and negative acknowledgements", async (t) => {
  const { requests, responses, signal } = network(t);
  responses.push(Response.json(issued));
  const session = await createHttpChatTransport({
    ...config,
    attachments: true,
  }).start(visitor, signal);
  for (const file of [
    new File([], "empty", { type: "image/png" }),
    new File(["x"], "bad", { type: "text/html" }),
    new File(["x"], "bad", { type: "constructor" }),
  ]) {
    await assert.rejects(session.upload!(file, "id", signal));
  }
  for (const invalid of [
    { requestId: "a/b" },
    { text: "" },
    { text: "x".repeat(65_537) },
    { text: "\u0000" },
    { attachmentId: "x/y" },
  ]) {
    await assert.rejects(session.send({ ...message, ...invalid }, signal));
  }
  assert.equal(requests.length, 1);
  responses.push(
    Response.json({ id: "../" }),
    Response.json({ accepted: false, messageId: "send" }),
    new Response(null, { status: 204 }),
    new Error("private"),
  );
  await assert.rejects(
    session.upload!(
      new File(["bytes"], "valid", { type: "image/jpeg" }),
      "id",
      signal,
    ),
  );
  for (let i = 0; i < 3; i++)
    await assert.rejects(session.send(message, signal));
  assert.equal(requests.length, 5);
  assert.deepEqual(await requests.at(-1)!.json(), {
    messageId: "send",
    text: "Hello",
  });
});

test("the MIME-specific upload ceiling rejects one extra byte before fetch", async (t) => {
  const { requests, responses, signal } = network(t);
  responses.push(Response.json(issued), Response.json({ id: "media" }));
  const session = await createHttpChatTransport({
    ...config,
    attachments: true,
  }).start(visitor, signal);
  const type = "image/png";
  const limit = MEDIA_LIMITS[type];
  const bytes = new Blob([new Uint8Array(limit)]);
  const oversized = new File([bytes, "x"], "large.png", { type });
  await assert.rejects(session.upload!(oversized, "large", signal));
  assert.equal(requests.length, 1);
  const atLimit = new File([bytes], "allowed.png", { type });
  assert.equal(await session.upload!(atLimit, "allowed", signal), "media");
  checkRequest(requests[1], "/attachments");
  assert.equal(requests[1].headers.get("Idempotency-Key"), "allowed");
});

async function subscribe(t: TestContext) {
  const net = network(t);
  const first = stream();
  net.responses.push(Response.json(issued), first.response);
  const session = await createHttpChatTransport(config).start(
    visitor,
    net.signal,
  );
  const seen: ChatEvent[] = [];
  session.subscribe((event) => seen.push(event), net.signal);
  await setImmediate();
  assert.deepEqual(seen, [offline, online]);
  return { ...net, first, seen, session };
}

const encode = (text: string) => new TextEncoder().encode(text);
test("sends and complete reply events enforce the same text ceiling", async (t) => {
  const { session, signal, requests, responses, first, seen } =
    await subscribe(t);
  const text = "س".repeat(65_536);
  await assert.rejects(session.send({ ...message, text: text + "س" }, signal));
  assert.equal(requests.length, 2);
  responses.push(
    Response.json({ accepted: true, messageId: message.requestId }),
  );
  await session.send({ ...message, text }, signal);
  assert.deepEqual(await requests[2].json(), {
    messageId: message.requestId,
    text,
  });

  const frame = (id: string, text: string) =>
    `id: ${id}\ndata: ${JSON.stringify({ ...reply, id, text })}\n\n`;
  first.source.enqueue(encode(frame("ok", text) + frame("large", text + "س")));
  await setImmediate();
  assert.deepEqual(seen, [
    offline,
    online,
    { ...reply, id: "ok", text },
    offline,
  ]);
  assert.ok(first.cancelled());
});

test("resume only complete frames, handle split CRLF and UTF-8, strip metadata and deduplicate replay", async (t) => {
  const { seen, first, requests, responses, lifetime } = await subscribe(t);
  checkRequest(requests[1], "/events");
  assert.equal(requests[1].headers.has("Last-Event-ID"), false);
  const record = JSON.stringify({ ...reply, private: "ignored" }).replace(
    ",",
    ",\r\ndata: ",
  );
  for (const byte of encode(
    `: heartbeat\r\n\r\nid: cursor\r\nevent: reply\r\ndata: ${record}\r\n\r\nid: incomplete\r\n`,
  )) {
    first.source.enqueue(Uint8Array.of(byte));
  }
  first.source.close();
  await setImmediate();
  assert.deepEqual(seen, [offline, online, reply, offline]);
  const next = stream();
  responses.push(next.response);
  t.mock.timers.tick(500);
  await setImmediate();
  checkRequest(requests[2], "/events");
  assert.equal(requests[2].headers.get("Last-Event-ID"), "cursor");
  const second = { ...reply, id: "two", text: "Hello" };
  next.source.enqueue(
    encode(
      `id: cursor\ndata: ${JSON.stringify(reply)}\n\nid: next\rdata:${JSON.stringify(second)}\r\r`,
    ),
  );
  await setImmediate();
  lifetime.abort();
  await setImmediate();
  assert.deepEqual(seen, [offline, online, reply, offline, online, second]);
  assert.equal(next.cancelled(), true);
  assert.equal(requests[2].signal.aborted, true);
});

test("malformed or oversized frames stop without delivery or reconnection", async (t) => {
  const { responses, requests, signal } = network(t);
  const data = JSON.stringify(reply);
  for (const bad of [
    `id: ../bad\ndata: ${data}\n\n`,
    `data: ${data}\n\n`,
    "id: bad\ndata: {\n\n",
    'id: bad\ndata: {"type":"outgoing"}\n\n',
    "x".repeat(400000),
    Uint8Array.of(255),
  ]) {
    const source = stream();
    responses.push(Response.json(issued), source.response);
    const session = await createHttpChatTransport(config).start(
      visitor,
      signal,
    );
    const seen: ChatEvent[] = [];
    session.subscribe((event) => seen.push(event), signal);
    const count = requests.length;
    source.source.enqueue(typeof bad === "string" ? encode(bad) : bad);
    await setImmediate();
    assert.deepEqual(seen, [offline, online, offline]);
    assert.ok(source.cancelled());
    t.mock.timers.tick(3000);
    await assert.rejects(session.send(message, signal));
    assert.equal(requests.length, count);
  }
});

test("bound reconnects after idle timeout and transient failures", async (t) => {
  const { requests, responses, first, seen } = await subscribe(t);
  responses.push(
    new Error("offline"),
    new Response(null, { status: 503 }),
    new Error("offline"),
  );
  t.mock.timers.tick(45_000);
  await setImmediate();
  assert.equal(first.cancelled(), true);
  for (const delay of [500, 1000, 2000, 5000]) {
    t.mock.timers.tick(delay);
    await setImmediate();
  }
  assert.deepEqual(seen, [offline, online, offline]);
  assert.equal(requests.length, 5);
  for (const request of requests.slice(1)) checkRequest(request, "/events");
});

test("expiry aborts both stream and pending writes and prevents session reuse", async (t) => {
  const { requests, responses, session, seen, signal, first } =
    await subscribe(t);
  responses.push(new Promise(() => {}));
  t.mock.timers.setTime((issued.expiresAt - 1) * 1000);
  const pending = session.send(message, signal);
  t.mock.timers.tick(1000);
  await assert.rejects(pending);
  await setImmediate();
  assert.deepEqual(seen, [offline, online, offline]);
  assert.equal(first.cancelled(), true);
  assert.ok(requests[2].signal.aborted);
  await assert.rejects(session.send(message, signal));
  assert.equal(requests.length, 3);
});

test("a denied write immediately closes the stream and cancels future sends", async (t) => {
  const { requests, responses, session, seen, signal, first } =
    await subscribe(t);
  responses.push(new Response(null, { status: 401 }));
  await assert.rejects(session.send(message, signal));
  await setImmediate();
  assert.deepEqual(seen, [offline, online, offline]);
  assert.equal(first.cancelled(), true);
  await assert.rejects(session.send(message, signal));
  assert.equal(requests.length, 3);
});

test("SSE requires a successful event stream and never reconnects on denial", async (t) => {
  const { requests, responses, signal } = network(t);
  for (const response of [
    new Response("bad MIME"),
    new Response(null, { status: 403 }),
  ]) {
    responses.push(Response.json(issued), response);
    const session = await createHttpChatTransport(config).start(
      visitor,
      signal,
    );
    const seen: ChatEvent[] = [];
    session.subscribe((event) => seen.push(event), signal);
    await setImmediate();
    t.mock.timers.tick(5000);
    await setImmediate();
    assert.deepEqual(seen, [offline]);
    await assert.rejects(session.send(message, signal));
  }
  assert.equal(requests.length, 4);
});

test("a suspended tab checks expiry before accepting more replies or sending", async (t) => {
  const { session, first, requests, signal, seen } = await subscribe(t);
  t.mock.timers.setTime(issued.expiresAt * 1000);
  first.source.enqueue(encode(`id: c1\ndata: ${JSON.stringify(reply)}\n\n`));
  await setImmediate();
  assert.deepEqual(seen, [offline, online, offline]);
  await assert.rejects(session.send(message, signal));
  assert.equal(requests.length, 2);
});
