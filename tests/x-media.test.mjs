import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  uploadXMedia,
  checkXMedia,
  xMediaForDispatch,
} from "../services/connector-worker/dist/packages/connectors/src/x/media.js";

const { deepEqual, equal, rejects, throws, ok } = assert;
const now = 1_800_000_000_000;
const id = "1880028106020515840";
const uploaded = { id, expires_after_secs: 60 };
const pending = {
  ...uploaded,
  processing_info: { state: "pending", check_after_secs: 2 },
};
const ack = { expires_at: now / 1000 + 45 };
const denied = { code: "X_MEDIA_DENIED", retryable: false };
const unknown = {
  code: "X_MEDIA_UNKNOWN",
  outcomeKnown: false,
  retryable: false,
};
const response = (data) => Response.json({ data });
const base = "/2/media/upload";
const binding = { tenantId: "tenant", connectionId: "conn", accountId: "10" };
const jpeg = Buffer.from([255, 216, 255, 217]);
const gif = Buffer.from("GIF89a");
const mp4 = Buffer.from("0000ftypmp42");

test.beforeEach((t) =>
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now }),
);

function fixture(kind = "dm", mimeType = "image/jpeg", bytes = jpeg) {
  const owner = {
    ...binding,
    assetId: "asset",
    mediaObjectId: "object",
    conversationId: kind === "mention" ? "x:10:mention:22:87" : "x:10:dm:22",
  };
  const target = {
    peerId: "22",
    route: kind === "dm" ? { kind } : { kind, postId: "87" },
  };
  const grant = {
    owner,
    target,
    mode: "approved",
    meteredApproved: true,
    subscriptionVerified: true,
    scopes: [
      "tweet.read",
      "users.read",
      "media",
      ...(kind === "mention" ? ["tweet.write"] : ["dm.read", "dm.write"]),
    ],
  };
  const record = {
    tenantId: binding.tenantId,
    id: "object",
    scanState: "CLEAN",
    mimeType,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    byteSize: bytes.length,
    expiresAt: new Date(now + 2 * 86400000).toISOString(),
  };
  const asset = {
    owner: { ...owner },
    record,
    ...(mimeType === "video/mp4" && { durationMs: 140000 }),
  };
  const calls = [];
  function transport(...results) {
    return async ({ signal, ...request }) => {
      ok(signal instanceof AbortSignal);
      calls.push(request);
      const next = results.shift();
      return typeof next === "function" ? next() : response(next);
    };
  }
  return { grant, asset, bytes, record, owner, calls, transport };
}

test("one request uses only the exact scoped X category and base64 payload", async () => {
  for (const [kind, mime, bytes, category] of [
    ["dm", "image/jpeg", jpeg, "dm_image"],
    [
      "mention",
      "image/png",
      Buffer.from("89504e470d0a1a0a", "hex"),
      "tweet_image",
    ],
    ["mention-to-dm", "image/webp", Buffer.from("RIFF0000WEBP"), "dm_image"],
    ["dm", "image/gif", gif, "dm_gif"],
    ["mention", "image/gif", gif, "tweet_gif"],
  ]) {
    const { grant, asset, calls, transport } = fixture(kind, mime, bytes);
    const saved = await uploadXMedia(
      grant,
      asset,
      bytes,
      transport({ ...uploaded, size: bytes.length }),
    );
    deepEqual(calls, [
      {
        ...binding,
        method: "POST",
        path: base,
        body: { media_category: category, media: bytes.toString("base64") },
      },
    ]);
    equal(saved.expiresAt, now + 60000);
    equal(saved.category, category);
    deepEqual(
      xMediaForDispatch(grant, asset, JSON.parse(JSON.stringify(saved))),
      {
        target: { ...grant.target, mediaId: id },
        attachment: { type: "IMAGE", providerMediaId: id },
      },
    );
  }
});

test("chunk upload snapshots scanned bytes and respects the tightest session expiry", async () => {
  const bytes = Buffer.alloc(5_000_001, 1);
  gif.copy(bytes);
  const original = Buffer.from(bytes);
  const { grant, asset, calls, transport } = fixture("dm", "image/gif", bytes);
  const saved = await uploadXMedia(
    grant,
    asset,
    bytes,
    transport(
      () => {
        bytes.fill(0);
        return response(uploaded);
      },
      ack,
      ack,
      { id, size: bytes.length, expires_after_secs: 300 },
    ),
  );
  equal(saved.expiresAt, now + 45000);
  deepEqual(
    calls.map(({ method, path }) => [method, path]),
    [
      ["POST", base + "/initialize"],
      ["POST", base + "/" + id + "/append"],
      ["POST", base + "/" + id + "/append"],
      ["POST", base + "/" + id + "/finalize"],
    ],
  );
  deepEqual(calls[0].body, {
    media_category: "dm_gif",
    media_type: "image/gif",
    total_bytes: bytes.length,
  });
  for (const i of [0, 1]) {
    const { segment_index, media } = calls[i + 1].body;
    equal(segment_index, i);
    deepEqual(
      Buffer.from(media, "base64"),
      original.subarray(i * 4000000, (i + 1) * 4000000),
    );
  }
  equal("body" in calls[3], false);
});

test("video requires finalization and resumes one status request per due checkpoint", async (t) => {
  for (const kind of ["mention", "mention-to-dm"]) {
    const { grant, asset, calls, transport } = fixture(kind, "video/mp4", mp4);
    const send = transport(
      uploaded,
      ack,
      pending,
      { id, processing_info: { state: "in_progress", check_after_secs: 3 } },
      { id, processing_info: { state: "succeeded" }, expires_after_secs: 120 },
    );
    const saved = await uploadXMedia(grant, asset, mp4, send);
    equal(
      calls[0].body.media_category,
      kind === "mention" ? "tweet_video" : "dm_video",
    );
    equal(saved.state, "processing");
    equal(saved.checkAt, Date.now() + 2000);
    throws(() => xMediaForDispatch(grant, asset, saved), denied);
    await rejects(checkXMedia(grant, asset, saved, send), denied);
    equal(calls.length, 3);
    t.mock.timers.tick(2000);
    const next = await checkXMedia(grant, asset, structuredClone(saved), send);
    equal(next.state, "processing");
    equal(next.checkAt, Date.now() + 3000);
    t.mock.timers.tick(3000);
    const done = await checkXMedia(grant, asset, next, send);
    equal(done.expiresAt, saved.expiresAt);
    const status = {
      ...binding,
      method: "GET",
      path: base + "?command=STATUS&media_id=" + id,
    };
    deepEqual(calls.slice(3), [status, status]);
    deepEqual(xMediaForDispatch(grant, asset, done).attachment, {
      type: "VIDEO",
      providerMediaId: id,
    });
    await rejects(checkXMedia(grant, asset, done, send), denied);
  }
});

test("deny missing approval or route authority before I/O", async () => {
  for (const kind of ["mention", "dm", "mention-to-dm"]) {
    const { grant, asset, calls, transport } = fixture(kind);
    for (const overrides of [
      { mode: "simulation" },
      { meteredApproved: false },
      { subscriptionVerified: false },
      { timeoutMs: 0 },
      { timeoutMs: 60001 },
      { url: "https://untrusted.example/" },
      { target: { ...grant.target, peerId: "10" } },
      { target: { ...grant.target, peerId: "23" } },
      { target: { ...grant.target, mediaId: id } },
      ...grant.scopes.map((s) => ({
        scopes: grant.scopes.filter((scope) => scope !== s),
      })),
    ])
      await rejects(
        uploadXMedia({ ...grant, ...overrides }, asset, jpeg, transport()),
        denied,
      );
    equal(calls.length, 0);
  }
});

test("independent asset and receipt bindings cannot be reused across dispatches", async (t) => {
  const { grant, asset, owner, calls, transport } = fixture();
  const send = transport(pending, uploaded);
  const processing = await uploadXMedia(grant, asset, jpeg, send);
  const ready = await uploadXMedia(grant, asset, jpeg, send);
  t.mock.timers.tick(2000);
  for (const key of Object.keys(owner)) {
    const foreign = { ...owner, [key]: key === "accountId" ? "11" : "other" };
    await rejects(
      uploadXMedia(grant, { ...asset, owner: foreign }, jpeg, send),
      denied,
    );
    await rejects(
      checkXMedia(grant, asset, { ...processing, owner: foreign }, send),
      denied,
    );
    throws(
      () => xMediaForDispatch(grant, asset, { ...ready, owner: foreign }),
      denied,
    );
  }
  for (const other of [
    fixture("mention"),
    fixture("mention-to-dm"),
    fixture("dm", "image/gif", gif),
  ]) {
    await rejects(
      checkXMedia(other.grant, other.asset, processing, send),
      denied,
    );
    throws(() => xMediaForDispatch(other.grant, other.asset, ready), denied);
  }
  for (const replacement of [
    { category: "tweet_image" },
    { uploadId: "1/other" },
    { expiresAt: now + 86400001 },
  ]) {
    await rejects(
      checkXMedia(grant, asset, { ...processing, ...replacement }, send),
      denied,
    );
    throws(
      () => xMediaForDispatch(grant, asset, { ...ready, ...replacement }),
      denied,
    );
  }
  grant.meteredApproved = false;
  await rejects(checkXMedia(grant, asset, processing, send), denied);
  throws(() => xMediaForDispatch(grant, asset, ready), denied);
  equal(calls.length, 2);
});

test("reject stale, unsafe, mismatched and oversized assets without requests", async () => {
  const { grant, asset, record, calls, transport } = fixture();
  const send = transport();
  for (const patch of [
    { scanState: "STAGING" },
    { scanState: "INFECTED" },
    { tenantId: "other" },
    { id: "other" },
    { expiresAt: new Date(now).toISOString() },
    { expiresAt: "invalid" },
    { sha256: "0".repeat(64) },
    { mimeType: "image/svg+xml" },
    { mimeType: "audio/mp4" },
    { byteSize: 0 },
    { byteSize: 3 },
    { url: "https://untrusted.example/" },
  ])
    await rejects(
      uploadXMedia(
        grant,
        { ...asset, record: { ...record, ...patch } },
        jpeg,
        send,
      ),
      denied,
    );
  for (const bytes of [Buffer.from("oops"), "https://untrusted.example/", null])
    await rejects(uploadXMedia(grant, asset, bytes, send), denied);
  const video = fixture("dm", "video/mp4", mp4);
  for (const durationMs of [undefined, 499, 140001])
    await rejects(
      uploadXMedia(grant, { ...video.asset, durationMs }, mp4, send),
      denied,
    );
  const tooLarge = fixture("dm", "image/png", Buffer.alloc(5000001));
  await rejects(
    uploadXMedia(grant, tooLarge.asset, tooLarge.bytes, send),
    denied,
  );
  equal(calls.length, 0);
});

test("asset expiry and the DM 24 hour cutoff invalidate pending and ready results", async (t) => {
  const { grant, asset, record, calls, transport } = fixture();
  const send = transport(
    { ...uploaded, expires_after_secs: 999999 },
    pending,
    uploaded,
  );
  const capped = await uploadXMedia(grant, asset, jpeg, send);
  equal(capped.expiresAt, now + 86400000);
  record.expiresAt = new Date(now + 3000).toISOString();
  const processing = await uploadXMedia(grant, asset, jpeg, send);
  const ready = await uploadXMedia(grant, asset, jpeg, send);
  equal(ready.expiresAt, now + 3000);
  t.mock.timers.tick(3000);
  record.expiresAt = new Date(now + 2 * 86400000).toISOString();
  throws(() => xMediaForDispatch(grant, asset, ready), denied);
  await rejects(checkXMedia(grant, asset, processing, send), denied);
  t.mock.timers.tick(86400000 - 3000);
  throws(() => xMediaForDispatch(grant, asset, capped), denied);
  equal(calls.length, 3);
});

test("ambiguous and malformed outcomes are redacted and never replayed", async () => {
  for (const reply of [
    () => {
      throw new Error("private fixture");
    },
    () => new Response("private fixture"),
    () =>
      Response.json({
        data: uploaded,
        errors: [{ detail: "private fixture" }],
      }),
    () => new Response("a".repeat(65537)),
    () => new Response(Uint8Array.of(255)),
    ...[201, 302, 408, 503].map(
      (status) => () => new Response("private fixture", { status }),
    ),
    { id },
    { ...uploaded, id: 123 },
    { ...uploaded, id: "../other" },
    { ...uploaded, size: 99 },
    { ...uploaded, expires_after_secs: 0 },
    { ...uploaded, processing_info: { state: "other" } },
    { ...uploaded, processing_info: { state: "pending" } },
  ]) {
    const { grant, asset, transport, calls } = fixture();
    await rejects(uploadXMedia(grant, asset, jpeg, transport(reply)), {
      ...unknown,
      message: "X media outcome unknown",
    });
    equal(calls.length, 1);
  }
  const { grant, asset, transport } = fixture();
  await rejects(
    uploadXMedia(
      grant,
      asset,
      jpeg,
      transport(() => new Response("private fixture", { status: 402 })),
    ),
    {
      code: "X_MEDIA_REJECTED",
      status: 402,
      outcomeKnown: true,
      retryable: false,
    },
  );
});

test("stop at a bad chunk or mismatched finalization and reject inconclusive status", async (t) => {
  const { grant, asset, transport, calls } = fixture("dm", "video/mp4", mp4);
  await rejects(
    uploadXMedia(grant, asset, mp4, transport(uploaded, {})),
    unknown,
  );
  equal(calls.length, 2);
  await rejects(
    uploadXMedia(
      grant,
      asset,
      mp4,
      transport(uploaded, { expires_at: now / 1000 }),
    ),
    denied,
  );
  equal(calls.length, 4);
  for (const finalized of [
    { id },
    { id: "42", processing_info: { state: "succeeded" } },
  ])
    await rejects(
      uploadXMedia(grant, asset, mp4, transport(uploaded, ack, finalized)),
      unknown,
    );
  const saved = await uploadXMedia(
    grant,
    asset,
    mp4,
    transport(uploaded, ack, pending),
  );
  t.mock.timers.tick(2000);
  for (const data of [
    { id },
    { id: "42", processing_info: { state: "succeeded" } },
  ])
    await rejects(checkXMedia(grant, asset, saved, transport(data)), unknown);
  await rejects(
    checkXMedia(
      grant,
      asset,
      saved,
      transport({ id, processing_info: { state: "failed" } }),
    ),
    { code: "X_MEDIA_FAILED", outcomeKnown: true, retryable: false },
  );
});

test("recheck the immutable content digest and video entitlement before dispatch", async () => {
  const { grant, asset, record, transport } = fixture(
    "mention",
    "video/mp4",
    mp4,
  );
  asset.durationMs = 1_200_000;
  const done = await uploadXMedia(
    grant,
    asset,
    mp4,
    transport(uploaded, ack, { id, processing_info: { state: "succeeded" } }),
  );
  equal(xMediaForDispatch(grant, asset, done).target.mediaId, id);
  throws(
    () => xMediaForDispatch(grant, { ...asset, durationMs: 1_200_001 }, done),
    denied,
  );
  record.sha256 = "a".repeat(64);
  throws(() => xMediaForDispatch(grant, asset, done), denied);
});

test("timeouts abort stalled transport and response reads without retry", async (t) => {
  const { grant, asset } = fixture();
  for (const stallBody of [false, true]) {
    const started = Promise.withResolvers();
    let calls = 0;
    const pending = uploadXMedia(
      { ...grant, timeoutMs: 50 },
      asset,
      jpeg,
      async ({ signal }) => {
        calls++;
        if (!stallBody) {
          started.resolve(signal);
          return new Promise(() => {});
        }
        return new Response(
          new ReadableStream({
            pull() {
              started.resolve(signal);
              return new Promise(() => {});
            },
          }),
        );
      },
    );
    const signal = await started.promise;
    t.mock.timers.tick(50);
    await rejects(pending, unknown);
    equal(signal.aborted, true);
    equal(calls, 1);
  }
});
