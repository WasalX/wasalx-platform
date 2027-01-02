import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { MessagingAdapterRegistry } from "../services/connector-worker/dist/packages/connectors/src/messaging-adapter-registry.js";
import { createSlackAdapter } from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";
import { ProviderError } from "../services/connector-worker/dist/packages/connectors/src/types.js";

const scope = { tenantId: "tenant-a", connectionId: "connection-a" };
const installation = { ...scope, teamId: "T1", appId: "A1", botUserId: "U1" };
const address = (value) => ({ type: "EXTERNAL_ID", value });
const bytes = Buffer.from("x%PDF-y").subarray(1, 6);
const attachment = {
  type: "FILE",
  fileName: "تقرير.pdf",
  mimeType: "application/pdf",
  sizeBytes: bytes.length,
};
const target = {
  conversationId: "G1",
  threadExternalId: "1710000000.001000",
  replyToExternalId: "1710000000.002000",
};
const message = {
  ...target,
  provider: "slack",
  direction: "OUTBOUND",
  id: "delivery",
  externalId: "pending",
  sender: address(installation.botUserId),
  recipients: [address(target.conversationId)],
  type: "MEDIA",
  mediaAttachments: [attachment],
  text: "مرفق",
  sentAt: "2024-03-09T16:00:00.000Z",
};
const ts = "1710000000.003000";
const id = "F123";
const upload = "https://files.slack.com/upload/v1/private_ticket";
const reserve = "files.getUploadURLExternal";
const complete = "files.completeUploadExternal";
const info = "files.info";
const steps = ["claim", reserve, "upload", "record", complete, info];
const unknown = { retryable: false, outcomeKnown: false };

function fixture({
  attempt,
  stop,
  fail,
  completeRequest,
  thread = target.threadExternalId,
  disabled,
  credentialsFor,
} = {}) {
  const controller = new AbortController();
  const calls = [];
  const capture = (step, value) => {
    calls.push([step, value]);
    if (stop === step) controller.abort(Error(upload));
    if (fail === step) throw Error(upload);
  };
  const fileAttempt = {
    ...scope,
    ...target,
    messageId: message.id,
    attachment,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    signal: controller.signal,
    async claimBytes() {
      capture("claim");
      return bytes;
    },
    async recordUploaded(providerMediaId) {
      capture("record", providerMediaId);
      return true;
    },
    ...attempt,
  };
  const registry = new MessagingAdapterRegistry();
  const slack = createSlackAdapter({
    installation,
    fileAttempt: disabled ? undefined : fileAttempt,
    credentialsFor:
      credentialsFor ??
      ((context) => ({
        ...context,
        botToken: "bot",
        signingSecret: "sign",
      })),
    resolveDns: async () => [{ address: "1.1.1.1", family: 4 }],
    fetchImpl: async (url, init) => {
      const method = String(url) === upload ? "upload" : url.pathname.slice(5);
      capture(method, init);
      if (method === reserve)
        return Response.json({ ok: true, file_id: id, upload_url: upload });
      if (method === "upload") return new Response("OK - 5");
      if (method === complete && completeRequest)
        return completeRequest(init.signal, controller);
      if (method === complete)
        return Response.json({ ok: true, files: [{ id }] });
      const shares = { private: { G1: [{ ts, thread_ts: thread }] } };
      return Response.json({ ok: true, file: { id, shares } });
    },
  });
  registry.registerCanonicalAdapter(slack);
  const adapter = registry.getCanonical("slack");
  return {
    calls,
    controller,
    send: (patch) => adapter.sendCanonicalMessage({ ...message, ...patch }),
    history: () => calls.map(([step]) => step),
  };
}

test("canonical Slack files claim locked bytes, persist the verified upload and round-trip the matching share", async () => {
  for (const thread of [target.threadExternalId, target.replyToExternalId]) {
    const threadExternalId =
      thread === target.threadExternalId ? thread : undefined;
    const { send, history, calls } = fixture({
      attempt: { threadExternalId },
      thread,
    });
    const result = await send({ threadExternalId });
    assert.deepEqual(history(), steps);
    assert.deepEqual(result, {
      ...message,
      threadExternalId,
      mediaAttachments: [{ ...attachment, providerMediaId: id }],
      externalId: ts,
      sentAt: "2024-03-09T16:00:00.003Z",
    });
    assert.deepEqual(
      [...calls[1][1].body],
      [
        ["filename", attachment.fileName],
        ["length", "5"],
      ],
    );
    assert.deepEqual(calls[2][1].body, new Uint8Array(bytes));
    assert.equal(calls[2][1].headers.authorization, undefined);
    assert.equal(calls[3][1], id);
    assert.deepEqual(JSON.parse(calls[4][1].body), {
      files: [{ id, title: attachment.fileName }],
      channel_id: target.conversationId,
      thread_ts: thread,
      initial_comment: message.text,
    });
    assert.equal(calls[5][1].body.get("file"), id);
    await assert.rejects(send(), { retryable: false });
    assert.deepEqual(history(), steps);
  }
});

test("unprepared files require an exact active server attempt before claiming bytes", async () => {
  const invalid = { code: "SLACK_INVALID_REQUEST", retryable: false };
  const disabled = fixture({ disabled: true });
  await assert.rejects(
    disabled.send({
      metadata: { ...scope, bytes: [0], url: upload, providerMediaId: id },
    }),
    invalid,
  );
  assert.deepEqual(disabled.history(), []);
  for (const attempt of [
    { tenantId: "tenant-b" },
    { connectionId: "connection-b" },
    { messageId: "other" },
    { conversationId: "D1" },
    { threadExternalId: undefined },
    { replyToExternalId: "1710000000.004000" },
    { signal: undefined },
    { signal: AbortSignal.abort() },
    { sha256: "bad" },
    { claimBytes: undefined },
    { recordUploaded: undefined },
    { attachment: undefined },
    ...[
      { fileName: "other.pdf" },
      { sizeBytes: 6 },
      { type: "DOCUMENT" },
      { mimeType: "application/zip" },
    ].map((patch) => ({ attachment: { ...attachment, ...patch } })),
  ]) {
    const { send, history } = fixture({ attempt });
    await assert.rejects(send(), invalid);
    assert.deepEqual(history(), []);
  }
});

test("a locked send cannot redirect, switch to a prepared ID or select a source in metadata", async () => {
  const { send, history } = fixture();
  for (const patch of [
    { type: "TEXT", mediaAttachments: undefined },
    { conversationId: "C2", recipients: [address("C2")] },
    { threadExternalId: "1710000000.123456" },
    { replyToExternalId: "bad" },
    { metadata: { connectionId: "connection-b" } },
    { mediaAttachments: [] },
    { mediaAttachments: [attachment, attachment] },
    ...[
      { url: upload },
      { providerMediaId: id },
      { providerMediaId: "invalid" },
      { metadata: { bytes: [0, 1], url: upload } },
    ].map((change) => ({ mediaAttachments: [{ ...attachment, ...change }] })),
  ]) {
    await assert.rejects(send(patch), { code: "SLACK_INVALID_REQUEST" });
  }
  assert.deepEqual(history(), []);
});

test("invalid file descriptors fail before the storage claim, invalid bytes before reservation", async () => {
  for (const change of [
    { fileName: "../file" },
    { mimeType: "text/unknown" },
    { mimeType: "application/pdf;invalid" },
    { type: "IMAGE" },
    { sizeBytes: 0 },
    { sizeBytes: 25_000_001 },
  ]) {
    const file = { ...attachment, ...change };
    const { send, history } = fixture({ attempt: { attachment: file } });
    await assert.rejects(send({ mediaAttachments: [file] }), {
      retryable: false,
    });
    assert.deepEqual(history(), []);
  }
  for (const value of [
    undefined,
    upload,
    [],
    bytes.subarray(1),
    Buffer.from("wrong"),
  ]) {
    const { send, history } = fixture({
      attempt: { claimBytes: async () => value },
    });
    await assert.rejects(send(), { retryable: false });
    assert.deepEqual(history(), []);
  }
});

test("the preparation scope must retain the locked bot credential", async () => {
  const contexts = [];
  const { send, history } = fixture({
    credentialsFor(context) {
      contexts.push(context);
      return {
        ...context,
        botToken: "bot-" + contexts.length,
        signingSecret: "sign",
      };
    },
  });
  await assert.rejects(send(), { code: "SLACK_CREDENTIAL_CONTEXT_INVALID" });
  assert.deepEqual(contexts, [scope, scope]);
  assert.deepEqual(history(), ["claim"]);
});

test("a fresh registry cannot replay an earlier uncertain delivery with a spent claim", async () => {
  let claimed = false;
  const attempt = {
    async claimBytes() {
      if (claimed) return undefined;
      claimed = true;
      return bytes;
    },
  };
  const first = fixture({ attempt, fail: complete });
  await assert.rejects(first.send(), unknown);
  assert.deepEqual(first.history(), steps.slice(1, 5));
  const second = fixture({ attempt });
  await assert.rejects(second.send(), unknown);
  assert.deepEqual(second.history(), []);
});

test("only an explicit durable acknowledgement releases completion", async () => {
  for (const result of [false, undefined, { ok: true }, id]) {
    const recorded = [];
    const { send, history } = fixture({
      attempt: {
        async recordUploaded(value) {
          recorded.push(value);
          return result;
        },
      },
    });
    await assert.rejects(send(), unknown);
    await assert.rejects(send(), unknown);
    assert.deepEqual(recorded, [id]);
    assert.deepEqual(history(), steps.slice(0, 3));
  }
  const hold = Promise.withResolvers();
  const recorded = Promise.withResolvers();
  const { send, history } = fixture({
    attempt: {
      async recordUploaded(value) {
        recorded.resolve(value);
        return hold.promise;
      },
    },
  });
  const pending = send();
  assert.equal(await recorded.promise, id);
  await assert.rejects(send(), unknown);
  assert.deepEqual(history(), steps.slice(0, 3));
  hold.resolve(true);
  assert.equal((await pending).externalId, ts);
  assert.deepEqual(history(), [...steps.slice(0, 3), complete, info]);
});

test("ambiguous claims, mutations, persistence or share reads never leak or replay", async () => {
  for (const fail of steps) {
    const { send, history } = fixture({ fail });
    await assert.rejects(send(), (error) => {
      assert.equal(error.retryable, false);
      assert.equal(error.outcomeKnown, false);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(
        error.stack + JSON.stringify(error),
        /private_ticket|تقرير|%PDF/u,
      );
      return true;
    });
    await assert.rejects(send(), unknown);
    assert.deepEqual(history(), steps.slice(0, steps.indexOf(fail) + 1));
  }
  const { send, history } = fixture({ thread: target.replyToExternalId });
  await assert.rejects(send(), unknown);
  await assert.rejects(send(), unknown);
  assert.deepEqual(history(), steps);
});

test("completion never trusts a ProviderError from cancellation, fetch or the response stream", async () => {
  const reason = new ProviderError(upload, true, "SLACK_API_REJECTED", 503);
  for (const completeRequest of [
    (signal, controller) => {
      controller.abort(reason);
      signal.throwIfAborted();
    },
    () => Promise.reject(reason),
    () =>
      new Response(
        new ReadableStream({
          start(stream) {
            stream.error(reason);
          },
        }),
      ),
  ]) {
    const { send, history } = fixture({ completeRequest });
    await assert.rejects(send(), (error) => {
      assert.doesNotMatch(
        error.stack + JSON.stringify(error),
        /private_ticket/u,
      );
      assert.equal(error.cause, undefined);
      assert.equal(error.status, undefined);
      assert.equal(error.retryable, false);
      assert.equal(error.outcomeKnown, false);
      return true;
    });
    await assert.rejects(send(), unknown);
    assert.deepEqual(history(), steps.slice(0, 5));
  }
});

test("operation cancellation reaches in-flight requests and prevents each subsequent step", async () => {
  for (const stop of steps) {
    const { send, history, calls } = fixture({ stop });
    await assert.rejects(
      send(),
      stop === "claim" ? { retryable: false } : unknown,
    );
    assert.deepEqual(history(), steps.slice(0, steps.indexOf(stop) + 1));
    for (const [step, init] of calls) {
      if (step !== "claim" && step !== "record")
        assert.equal(init.signal.aborted, true);
    }
  }
});
