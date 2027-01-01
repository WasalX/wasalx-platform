import assert from "node:assert/strict";
import test from "node:test";
import { frameDocument } from "../app/web-chat/embed/document.ts";
import { acceptParent, connectFrame } from "../app/web-chat/embed/protocol.ts";
import { frameTransport, serveChat } from "../app/web-chat/embed/relay.ts";

const widgetId = "support";
const host = "https://store.example.test";
const widget = "https://widget.example.test";
const hostile = "https://store.example.test.evil.test";
const visitor = {
  name: "Visitor",
  email: "visitor@example.test",
  requestId: "start-1",
};

test("frame CSP and boot data use only configured origins and public fields", async () => {
  const brand = { name: '"><script>alert(1)</script>', secret: "private" };
  const render = (...allowedOrigins: string[]) =>
    frameDocument({ widgetId, brand, allowedOrigins, referrer: host + "/" });
  for (const origin of [
    "*",
    "null",
    "http://example.test",
    "https://*.example.test",
    host + "/",
    host + "; connect-src *",
    host + "@evil.test",
  ])
    assert.throws(() => render(host, origin));
  assert.throws(() => render());
  assert.throws(() => render(hostile));
  assert.throws(() =>
    frameDocument({ widgetId, brand, allowedOrigins: [host], referrer: null }),
  );
  const r = render(host, "https://other.example.test");
  const csp = r.headers.get("Content-Security-Policy")!;
  assert.ok(csp.endsWith("frame-ancestors " + host));
  assert.match(csp, /default-src 'none'; base-uri 'none'; form-action 'none'/u);
  assert.equal(r.headers.get("Cache-Control"), "no-store");
  assertFrame(await r.text(), brand.name);
});

function assertFrame(html: string, name: string) {
  assert.doesNotMatch(html, /private/iu);
  const boot = JSON.parse(
    decodeURIComponent(html.match(/data-chat="([^"]+)"/u)![1]),
  );
  assert.deepEqual(boot, {
    widgetId,
    brand: { name },
    parentOrigin: host,
  });
  assert.equal(
    html,
    `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/web-chat/frame.css">
<script type="module" src="/web-chat/frame.js"></script>
<main data-chat="${encodeURIComponent(JSON.stringify(boot))}"></main>`,
  );
}

test("script tags in branding remain data regardless of case or attributes", async () => {
  for (const name of [
    '"><SCRIPT>alert(1)</SCRIPT>',
    '"><ScRiPt src="/extra.js"></sCrIpT>',
  ]) {
    const response = frameDocument({
      widgetId,
      brand: { name },
      allowedOrigins: [host],
      referrer: host + "/",
    });
    assertFrame(await response.text(), name);
  }
});

function deliver(
  target: EventTarget,
  source: object,
  origin: string,
  data: unknown,
  ports: MessagePort[] = [],
) {
  target.dispatchEvent(
    Object.assign(new Event("message"), { source, origin, data, ports }),
  );
}

test("both windows pin source, exact origin, widget and one handshake", (t) => {
  const controller = new AbortController();
  let hello!: { nonce: string };
  let ready!: { nonce: string };
  let ports!: MessagePort[];
  const parent = Object.assign(new EventTarget(), {
    postMessage(data: typeof ready, origin: string, transfer: MessagePort[]) {
      assert.equal(origin, host);
      ready = data;
      ports = transfer;
    },
  });
  const frame = Object.assign(new EventTarget(), {
    parent,
    top: parent,
    location: { origin: widget },
    postMessage(data: typeof hello, origin: string) {
      assert.equal(origin, widget);
      hello = data;
    },
  });
  t.after(() => {
    controller.abort();
    Reflect.deleteProperty(globalThis, "window");
    ports?.[0].close();
  });
  let mounts = 0;
  let accepts = 0;
  Object.assign(globalThis, { window: frame });
  acceptParent(widgetId, host, (port, locale) => {
    t.after(() => port.close());
    assert.equal(locale, "ar");
    mounts++;
  });
  Object.assign(globalThis, { window: parent });
  connectFrame(
    frame as unknown as Window,
    widget,
    widgetId,
    "ar",
    () => accepts++,
    controller.signal,
  );
  Object.assign(globalThis, { window: frame });
  deliver(frame, {}, host, hello);
  deliver(frame, parent, hostile, hello);
  deliver(frame, parent, "null", hello);
  deliver(frame, parent, host, { ...hello, widgetId: "other" });
  assert.equal(mounts, 0);
  deliver(frame, parent, host, hello);
  deliver(frame, parent, host, hello);
  assert.equal(mounts, 1);
  Object.assign(globalThis, { window: parent });
  deliver(parent, {}, widget, ready, ports);
  deliver(parent, frame, hostile, ready, ports);
  deliver(parent, frame, widget, { ...ready, nonce: "stale" }, ports);
  deliver(parent, frame, widget, ready);
  assert.equal(accepts, 0);
  deliver(parent, frame, widget, ready, ports);
  deliver(parent, frame, widget, ready, ports);
  assert.equal(accepts, 1);
});

test("relay keeps IDs and pre-chat inputs, filters private fields and errors, aborts on close", async (t) => {
  const { port1, port2 } = new MessageChannel();
  const controller = new AbortController();
  const { signal } = controller;
  t.after(() => {
    controller.abort();
    port2.close();
  });
  const messages: unknown[] = [];
  const subscriptions: AbortSignal[] = [];
  const sent: unknown[] = [];
  const closed = Promise.withResolvers<void>();
  port2.addEventListener("message", (event) => messages.push(event.data));
  serveChat(
    port1,
    {
      scope: "private",
      async start(input, lifetime) {
        subscriptions.push(lifetime);
        assert.deepEqual(input, visitor);
        if (subscriptions.length === 1) throw new Error("private failure");
        return {
          secret: "private",
          subscribe(receive) {
            const event = {
              type: "reply",
              id: "reply-1",
              text: "Hello",
              metadata: "private",
            } as const;
            receive(event);
          },
          async upload(file, id) {
            assert.equal(file.size, 1);
            assert.equal(id, "send-1");
            return "media-1";
          },
          async send(message) {
            sent.push(message);
            if (sent.length === 1) throw new Error("private");
          },
        };
      },
    },
    signal,
    () => {
      controller.abort();
      closed.resolve();
    },
  );
  const transport = frameTransport(port2, assert.fail);
  await assert.rejects(
    transport.start(visitor, signal),
    /Chat request failed/u,
  );
  assert.ok(subscriptions[0].aborted);
  const session = await transport.start(visitor, signal);
  const events: unknown[] = [];
  session.subscribe((event) => events.push(event), signal);
  assert.deepEqual(events, [{ type: "reply", id: "reply-1", text: "Hello" }]);
  const file = new File(["x"], "sample.txt");
  const attachmentId = await session.upload!(file, "send-1", signal);
  const message = { requestId: "send-1", text: "Hi", attachmentId };
  await assert.rejects(session.send(message, signal), /Chat request failed/u);
  await session.send(message, signal);
  assert.deepEqual(sent, [message, message]);
  await assert.rejects(session.send({ ...message, requestId: "../x" }, signal));
  assert.equal(sent.length, 2);
  assert.doesNotMatch(JSON.stringify(messages), /private/u);
  assert.equal(subscriptions[1].aborted, false);
  port2.postMessage({ type: "close" });
  await closed.promise;
  assert.ok(subscriptions[1].aborted);
});

test("a change of visitor scope aborts an in-flight start before subscription", async (t) => {
  const { port1, port2 } = new MessageChannel();
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  const resume = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  t.after(() => {
    controller.abort();
    port2.close();
  });
  let subscribed = false;
  const transport = {
    scope: "one",
    async start(_visitor: unknown, signal: AbortSignal) {
      started.resolve(signal);
      await resume.promise;
      return {
        subscribe() {
          subscribed = true;
        },
        async send() {
          assert.fail();
        },
      };
    },
  };
  serveChat(port1, transport, controller.signal, () => {
    controller.abort();
    closed.resolve();
  });
  port2.postMessage({ type: "start", id: 1, visitor });
  const signal = await started.promise;
  transport.scope = "two";
  resume.resolve();
  await closed.promise;
  assert.ok(signal.aborted);
  assert.equal(subscribed, false);
});
