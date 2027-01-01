import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { streamWebChatEvents } from "../services/control-api/dist/web-chat-events.js";

function fixture(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const writes = [];
  const response = Object.assign(new EventEmitter(), {
    write(data) {
      writes.push(data);
      return !this.blocked;
    },
    end() {
      this.ended = true;
    },
    destroy() {
      this.destroyed = true;
      this.emit("close");
    },
  });
  t.after(() => assert.deepEqual(response.eventNames(), []));
  return { response, writes };
}

const first = {
  expiresAt: 101_000,
  replies: [
    { id: "one", text: "مرحبا\r\nid: fake\n\n" },
    { id: "two", text: "end", private: "hidden" },
  ],
  more: true,
};

test("only public fields reach SSE and each full page advances the cursor once", async (t) => {
  const { response, writes } = fixture(t);
  const cursors = [];
  await streamWebChatEvents(response, first, async (after) => {
    cursors.push(after);
    return null;
  });
  assert.deepEqual(cursors, ["two"]);
  assert.deepEqual(writes, [
    'id: one\ndata: {"type":"reply","id":"one","text":"مرحبا\\r\\nid: fake\\n\\n"}\n\n' +
      'id: two\ndata: {"type":"reply","id":"two","text":"end"}\n\n',
  ]);
  assert.equal(response.ended, true);
});

test("idle polls preserve the last complete cursor and stop on revoked access", async (t) => {
  const { response, writes } = fixture(t);
  const cursors = [];
  const run = streamWebChatEvents(
    response,
    { ...first, replies: [], more: false },
    async (after) => {
      cursors.push(after);
      return null;
    },
    "previous",
  );
  assert.deepEqual(writes, [": heartbeat\n\n"]);
  t.mock.timers.tick(2000);
  await run;
  assert.deepEqual(cursors, ["previous"]);
  assert.equal(response.ended, true);
});

test("slow consumers must drain before another authorization or read", async (t) => {
  const { response } = fixture(t);
  response.blocked = true;
  const cursors = [];
  const run = streamWebChatEvents(response, first, async (after) => {
    cursors.push(after);
    return null;
  });
  assert.deepEqual(cursors, []);
  response.emit("drain");
  await run;
  assert.deepEqual(cursors, ["two"]);
});

for (const reason of ["close", "error", "timeout", "expiry"]) {
  test(`${reason} stops backpressure without another read`, async (t) => {
    const { response, writes } = fixture(t);
    response.blocked = true;
    const run = streamWebChatEvents(
      response,
      { ...first, expiresAt: reason === "expiry" ? 1100 : first.expiresAt },
      () => assert.fail("unexpected read"),
    );
    if (reason === "timeout" || reason === "expiry") {
      t.mock.timers.tick(reason === "expiry" ? 100 : 30_000);
      assert.equal(response.destroyed, true);
    } else response.emit(reason);
    await run;
    assert.equal(writes.length, 1);
  });
}

test("an abort during a database read discards its result", async (t) => {
  const { response, writes } = fixture(t);
  const next = Promise.withResolvers();
  const run = streamWebChatEvents(response, first, () => next.promise);
  response.destroy();
  next.resolve(first);
  await run;
  assert.equal(writes.length, 1);
});

test("expired or malformed pages are never partially emitted", async (t) => {
  const { response, writes } = fixture(t);
  await streamWebChatEvents(
    response,
    { ...first, expiresAt: 1000 },
    assert.fail,
  );
  for (const row of [
    { id: "fake\nevent", text: "body" },
    { id: "fake", text: "\u0000" },
    { id: "fake", text: "a".repeat(65_537) },
  ]) {
    await assert.rejects(
      streamWebChatEvents(
        response,
        { ...first, replies: [...first.replies, row] },
        assert.fail,
      ),
      /Invalid web chat reply/,
    );
  }
  assert.deepEqual(writes, []);
});
