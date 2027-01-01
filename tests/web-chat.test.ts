import assert from "node:assert/strict";
import test from "node:test";
import {
  createChat,
  type ChatEvent,
  type ChatSession,
  type ChatTransport,
} from "../app/web-chat/chat.ts";

const visitor = { name: "Visitor" };
const file = new File(["example"], "sample.txt");
const connected = { type: "connection", connected: true } as const;

test("pre-chat validates, serializes starts, and retries unchanged input with the same key", async () => {
  const starts: Parameters<ChatTransport["start"]>[0][] = [];
  const chat = createChat({
    scope: "example",
    async start(input) {
      starts.push(input);
      throw new Error("private error");
    },
  });
  await chat.start({ name: " " });
  assert.equal(starts.length, 0);
  const pending = chat.start({ name: " Visitor ", email: " " });
  assert.equal(chat.snapshot().phase, "starting");
  await Promise.all([pending, chat.start(visitor)]);
  assert.equal(chat.snapshot().phase, "startFailed");
  assert.doesNotMatch(JSON.stringify(chat.snapshot()), /private error/u);
  await chat.start(visitor);
  await chat.start({ ...visitor, email: "visitor@example.com" });
  assert.equal(starts.length, 3);
  assert.deepEqual(starts[0], {
    ...visitor,
    email: undefined,
    requestId: starts[1].requestId,
  });
  assert.notEqual(starts[1].requestId, starts[2].requestId);
});

test("only connected sessions send, deduplicate replay, and stop receiving on close", async () => {
  let receive!: (event: ChatEvent) => void;
  let stream!: AbortSignal;
  const sends: string[] = [];
  const chat = createChat({
    scope: "example",
    async start() {
      return {
        subscribe(listener, signal) {
          receive = listener;
          stream = signal;
        },
        async send({ text }) {
          sends.push(text);
        },
      };
    },
  });
  await chat.start(visitor);
  assert.equal(chat.send("early"), false);
  receive(connected);
  assert.equal(chat.snapshot().attachments, false);
  assert.equal(chat.send("no fallback", file), false);
  assert.equal(chat.send(" "), false);
  assert.equal(chat.send(" Hello "), true);
  const reply = { type: "reply", id: "1", text: "مرحبًا" } as const;
  receive(reply);
  receive({ ...connected, connected: false });
  assert.equal(chat.send("offline"), false);
  receive(connected);
  receive(reply);
  chat.close();
  assert.equal(stream.aborted, true);
  receive({ ...reply, id: "2" });
  assert.equal(chat.send("closed"), false);
  assert.deepEqual(sends, ["Hello"]);
  assert.deepEqual(chat.snapshot().messages.slice(1), [reply]);
});

test("upload failure, ambiguous send and double retry preserve one message and reuse its successful upload", async () => {
  const uploads: string[] = [];
  const sends: Parameters<ChatSession["send"]>[0][] = [];
  const chat = createChat({
    scope: "example",
    async start() {
      return {
        subscribe(receive) {
          receive(connected);
        },
        async upload(value, id) {
          assert.equal(value, file);
          uploads.push(id);
          return uploads.length === 1 ? " " : "asset";
        },
        async send(message) {
          sends.push(message);
          if (sends.length === 1) throw new Error("response lost");
        },
      };
    },
  });
  await chat.start(visitor);
  const changes: string[] = [];
  const unsubscribe = chat.subscribe(() => {
    const row = chat.snapshot().messages[0];
    if (row.type === "outgoing") changes.push(row.status);
  });
  assert.equal(chat.send("", file), true);
  const { id } = chat.snapshot().messages[0];
  await Promise.resolve();
  assert.deepEqual(changes, ["uploading", "uploadFailed"]);
  assert.equal(sends.length, 0);
  await chat.retry(id);
  const pending = chat.retry(id);
  assert.equal(chat.retry(id), undefined);
  await pending;
  assert.equal(chat.retry(id), undefined);
  assert.deepEqual(uploads, [id, id]);
  const body = { requestId: id, text: "", attachmentId: "asset" };
  assert.deepEqual(sends, [body, body]);
  assert.deepEqual(changes, [
    "uploading",
    "uploadFailed",
    "uploading",
    "sending",
    "unconfirmed",
    "sending",
    "sent",
  ]);
  assert.equal(chat.snapshot().messages.length, 1);
  unsubscribe();
});

test("closing during upload prevents the send even if the adapter resolves late", async () => {
  const sends: string[] = [];
  const chat = createChat({
    scope: "example",
    async start() {
      return {
        subscribe(receive) {
          receive(connected);
        },
        async upload() {
          return "asset";
        },
        async send(message) {
          sends.push(message.text);
        },
      };
    },
  });
  await chat.start(visitor);
  assert.equal(chat.send("draft", file), true);
  chat.close();
  await Promise.resolve();
  assert.deepEqual(sends, []);
});
