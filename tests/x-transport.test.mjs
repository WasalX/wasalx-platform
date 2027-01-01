import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { mockXDispatcher } from "./helpers/x-mock-dispatcher.mjs";
import {
  createAuthenticatedXAdapter,
  createAuthenticatedXMedia,
} from "../services/connector-worker/dist/packages/connectors/src/x/transport.js";
import { xMediaForDispatch } from "../services/connector-worker/dist/packages/connectors/src/x/media.js";
import { getSharedOutboundHttpPool } from "../services/connector-worker/dist/packages/core/src/http-pool.js";

const { deepEqual, equal, ok, rejects, throws } = assert;
const now = 1_800_000_000_000;
const binding = {
  tenantId: "tenant",
  connectionId: "channel",
  accountId: "10",
};
const scopes = [
  "users.read",
  "tweet.read",
  "dm.read",
  "dm.write",
  "tweet.write",
  "media",
];
const approved = { meteredApproved: true, subscriptionVerified: true };
const grant = {
  ...binding,
  clientId: "app",
  revision: "rev",
  mode: "public",
  scopes,
};
const token = "synthetic-token";
const current = {
  ...grant,
  ...approved,
  accessToken: token,
  expiresAt: now + 60000,
};
const direct = { peerId: "22", route: { kind: "dm" } };
const mention = { peerId: "22", route: { kind: "mention", postId: "87" } };
const access = { ...approved, mode: "approved", scopes, target: direct };
const config = {
  ...binding,
  access,
  signing: { kind: "oauth2", secret: "synthetic-signing" },
  timeoutMs: 1000,
};
const message = {
  id: "dispatch",
  provider: "x",
  direction: "OUTBOUND",
  externalId: "local",
  sentAt: "2024-01-01T00:00:00Z",
  sender: { type: "EXTERNAL_ID", value: "10" },
  recipients: [{ type: "EXTERNAL_ID", value: "22" }],
  conversationId: "x:10:dm:22",
  type: "TEXT",
  text: "مرحبا",
};
const owner = {
  ...binding,
  conversationId: message.conversationId,
  assetId: "asset",
  mediaObjectId: "object",
};
const dispatch = { ...access, owner, timeoutMs: 1000 };
const api = "https://api.x.com/2";
const upload = api + "/media/upload";
const dm = api + "/dm_conversations/with/22/messages";
const unknown = {
  code: "X_UNKNOWN_OUTCOME",
  message: "X delivery outcome unknown",
  retryable: false,
  outcomeKnown: false,
};
const denied = { code: "X_ACCESS_DENIED" };
const mediaUnknown = {
  code: "X_MEDIA_UNKNOWN",
  retryable: false,
  outcomeKnown: false,
};
const rate = { "x-rate-limit-remaining": "5", "retry-after": "private" };
const success = (data) =>
  Response.json({ data }, { status: 201, headers: rate });
const accepted = () =>
  success({ dm_event_id: "91", dm_conversation_id: "10-22" });
const receipt = { id: "44", expires_after_secs: 60 };
const resolveAccess = async () => current;
const options = (fetchImpl, overrides) => ({
  grant,
  resolveAccess,
  fetchImpl,
  ...overrides,
});
const adapter = (deps, target = direct) =>
  createAuthenticatedXAdapter(
    { ...config, access: { ...access, target } },
    deps,
  );

test.beforeEach((t) =>
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now }),
);

function asset(bytes, mimeType) {
  return {
    owner,
    record: {
      tenantId: owner.tenantId,
      id: owner.mediaObjectId,
      scanState: "CLEAN",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteSize: bytes.length,
      expiresAt: new Date(now + 60000).toISOString(),
      mimeType,
    },
    ...(mimeType === "video/mp4" && { durationMs: 1000 }),
  };
}

function wire(...responses) {
  const calls = [];
  const reads = [];
  const deps = options(
    async (url, init) => {
      calls.push([url, init]);
      return responses.shift();
    },
    {
      async resolveAccess(expected, signal) {
        reads.push([expected, signal]);
        return { ...current, scopes: [...scopes].reverse() };
      },
    },
  );
  function verify(expected) {
    equal(reads.length, expected.length);
    equal(calls.length, expected.length);
    for (const [i, [endpoint, method, body]] of expected.entries()) {
      const [url, init] = calls[i];
      equal(url, endpoint);
      equal(init.method, method);
      equal(init.redirect, "error");
      assert.notEqual(init.dispatcher, getSharedOutboundHttpPool("x"));
      equal(typeof init.dispatcher.dispatch, "function");
      ok(init.signal instanceof AbortSignal);
      equal(reads[i][1], init.signal);
      deepEqual(reads[i][0], grant);
      deepEqual(Object.fromEntries(init.headers), {
        authorization: "Bearer " + token,
        ...(body && { "content-type": "application/json" }),
      });
      deepEqual(init.body && JSON.parse(init.body), body);
    }
  }
  return { deps, verify };
}

test("only approved DM, private transition and public reply operations reach X", async () => {
  const { deps, verify } = wire(accepted(), accepted(), success({ id: "92" }));
  const result = await adapter(deps).sendCanonicalMessage(message);
  equal(result.externalId, "91");
  deepEqual(result.metadata, { rate: { "x-rate-limit-remaining": 5 } });
  const replyToExternalId = "87";
  await adapter(deps, {
    ...mention,
    route: { kind: "mention-to-dm", postId: "87" },
  }).sendCanonicalMessage({ ...message, replyToExternalId });
  const comment = await adapter(deps, mention).sendCanonicalMessage({
    ...message,
    conversationId: "x:10:mention:22:87",
    type: "COMMENT",
    replyToExternalId,
    commentId: "87",
  });
  equal(comment.externalId, "92");
  const text = message.text;
  verify([
    [dm, "POST", { text }],
    [dm, "POST", { text }],
    [api + "/tweets", "POST", { text, reply: { in_reply_to_tweet_id: "87" } }],
  ]);
});

test("a clean image can be uploaded and attached without exposing a request function", async () => {
  const bytes = Buffer.from([255, 216, 255, 217]);
  const source = asset(bytes, "image/jpeg");
  const { deps, verify } = wire(Response.json({ data: receipt }), accepted());
  const media = createAuthenticatedXMedia(dispatch, deps);
  deepEqual(Object.keys(media).sort(), ["check", "upload"]);
  const ready = await media.upload(source, bytes);
  const { target, attachment } = xMediaForDispatch(dispatch, source, ready);
  await adapter(deps, target).sendCanonicalMessage({
    ...message,
    type: "MEDIA",
    mediaAttachments: [attachment],
  });
  verify([
    [
      upload,
      "POST",
      { media_category: "dm_image", media: bytes.toString("base64") },
    ],
    [dm, "POST", { text: message.text, attachments: [{ media_id: "44" }] }],
  ]);
});

test("initialize, append, bodyless finalize and one due status read reauthorize independently", async (t) => {
  const bytes = Buffer.from("0000ftypmp42");
  const source = asset(bytes, "video/mp4");
  const { deps, verify } = wire(
    Response.json({ data: receipt }),
    Response.json({ data: { expires_at: now / 1000 + 45 } }),
    Response.json({
      data: {
        ...receipt,
        processing_info: { state: "pending", check_after_secs: 2 },
      },
    }),
    Response.json({
      data: { ...receipt, processing_info: { state: "succeeded" } },
    }),
  );
  const media = createAuthenticatedXMedia(dispatch, deps);
  const pending = await media.upload(source, bytes);
  t.mock.timers.tick(2000);
  equal((await media.check(source, pending)).state, "ready");
  verify([
    [
      upload + "/initialize",
      "POST",
      {
        media_category: "dm_video",
        media_type: "video/mp4",
        total_bytes: bytes.length,
      },
    ],
    [
      upload + "/44/append",
      "POST",
      { segment_index: 0, media: bytes.toString("base64") },
    ],
    [upload + "/44/finalize", "POST"],
    [upload + "?command=STATUS&media_id=44", "GET"],
  ]);
});

test("invalid approvals, cross-binding requests, forged destinations and scope expansion stop before lookup", async (t) => {
  const read = t.mock.fn(resolveAccess);
  const fetchImpl = t.mock.fn(accepted);
  const deps = options(fetchImpl, { resolveAccess: read });
  for (const changes of [
    { tenantId: "other" },
    { connectionId: "other" },
    { accountId: "11" },
    { revision: "" },
    { scopes: scopes.slice(0, 3) },
    { scopes: [...scopes, "other"] },
  ]) {
    const mismatch = { ...deps, grant: { ...grant, ...changes } };
    throws(() => adapter(mismatch), denied);
    throws(() => createAuthenticatedXMedia(dispatch, mismatch), denied);
  }
  for (const changes of [
    { meteredApproved: false },
    { subscriptionVerified: false },
    { scopes: [...scopes, "dm.write"] },
    { target: undefined },
    { target: { ...direct, peerId: "22/../../users/me" } },
  ]) {
    throws(
      () =>
        createAuthenticatedXAdapter(
          { ...config, access: { ...access, ...changes } },
          deps,
        ),
      denied,
    );
    throws(
      () => createAuthenticatedXMedia({ ...dispatch, ...changes }, deps),
      denied,
    );
  }
  throws(
    () =>
      createAuthenticatedXAdapter(
        { ...config, access: { mode: "simulation" } },
        deps,
      ),
    denied,
  );
  await rejects(
    adapter(deps).sendCanonicalMessage({
      ...message,
      metadata: { path: "/2/users/me" },
    }),
    denied,
  );
  const limited = createAuthenticatedXAdapter(
    { ...config, access: { ...access, scopes: scopes.slice(0, 3) } },
    deps,
  );
  await rejects(limited.sendCanonicalMessage(message), denied);
  equal(read.mock.callCount(), 0);
  equal(fetchImpl.mock.callCount(), 0);
});

test("current authority must exactly match the trusted OAuth snapshot and be fresh on every operation", async (t) => {
  const fetchImpl = t.mock.fn(accepted);
  for (const changes of [
    { tenantId: "other" },
    { connectionId: "other" },
    { accountId: "11" },
    { revision: "rev2" },
    { clientId: "other" },
    { mode: "confidential" },
    { scopes: scopes.slice(0, -1) },
    { scopes: [...scopes, "offline.access"] },
    { meteredApproved: false },
    { subscriptionVerified: false },
    { expiresAt: now },
    { expiresAt: Number.NaN },
    { accessToken: "secret://unresolved" },
    { accessToken: "bad\r\nheader" },
    { refreshToken: "never" },
    null,
  ]) {
    const deps = options(fetchImpl, {
      resolveAccess: async () => changes && { ...current, ...changes },
    });
    await rejects(adapter(deps).sendCanonicalMessage(message), unknown);
  }
  equal(fetchImpl.mock.callCount(), 0);
  const bytes = Buffer.from("0000ftypmp42");
  const init = t.mock.fn(async () => Response.json({ data: receipt }));
  const media = createAuthenticatedXMedia(
    dispatch,
    options(init, {
      resolveAccess: async () => (init.mock.callCount() ? null : current),
    }),
  );
  await rejects(media.upload(asset(bytes, "video/mp4"), bytes), mediaUnknown);
  equal(init.mock.callCount(), 1);
});

test("redirects, oversized responses and private errors never leak or trigger a replay", async (t) => {
  const fail = () => {
    throw new Error("private " + token);
  };
  for (const result of [
    fail,
    () => Response.redirect("https://example.invalid/"),
    () => Object.defineProperty(accepted(), "redirected", { value: true }),
    () => new Response("x".repeat(65537), { status: 201 }),
    () => new Response("private", { status: 201 }),
  ]) {
    const fetchImpl = t.mock.fn(result);
    await rejects(
      adapter(options(fetchImpl)).sendCanonicalMessage(message),
      unknown,
    );
    equal(fetchImpl.mock.callCount(), 1);
  }
  const fetchImpl = t.mock.fn(
    () => new Response("private", { status: 402, headers: rate }),
  );
  await rejects(
    adapter(options(fetchImpl, { resolveAccess: fail })).sendCanonicalMessage(
      message,
    ),
    unknown,
  );
  equal(fetchImpl.mock.callCount(), 0);
  await rejects(adapter(options(fetchImpl)).sendCanonicalMessage(message), {
    code: "X_CREDITS_REQUIRED",
    status: 402,
    message: "X send failed",
    retryable: false,
    rate: { "x-rate-limit-remaining": 5 },
  });
  equal(fetchImpl.mock.callCount(), 1);
});

test("late credential resolution cannot start a write after cancellation or timeout", async (t) => {
  const fetchImpl = t.mock.fn(accepted);
  for (const local of [false, true]) {
    const cancel = new AbortController();
    const pending = Promise.withResolvers();
    const read = t.mock.fn(() => pending.promise);
    const x = adapter(
      options(fetchImpl, { resolveAccess: read, signal: cancel.signal }),
    );
    const result = x.sendCanonicalMessage(message);
    if (local) t.mock.timers.tick(config.timeoutMs);
    else cancel.abort(new Error("private"));
    await rejects(result, unknown);
    equal(read.mock.calls[0].arguments[1].aborted, true);
    pending.resolve(current);
    await pending.promise;
    if (!local) {
      await rejects(x.sendCanonicalMessage(message), unknown);
      equal(read.mock.callCount(), 1);
    }
  }
  equal(fetchImpl.mock.callCount(), 0);
});

test("a late fetch is discarded and cancelled even when it ignores upstream abort", async (t) => {
  const cancel = new AbortController();
  const started = Promise.withResolvers();
  const late = Promise.withResolvers();
  const discarded = Promise.withResolvers();
  const fetchImpl = t.mock.fn((_url, init) => {
    started.resolve(init.signal);
    return late.promise;
  });
  const x = adapter(options(fetchImpl, { signal: cancel.signal }));
  const result = x.sendCanonicalMessage(message);
  const signal = await started.promise;
  cancel.abort(new Error("private"));
  await rejects(result, unknown);
  equal(signal.aborted, true);
  late.resolve(
    new Response(new ReadableStream({ cancel: discarded.resolve }), {
      status: 201,
    }),
  );
  await discarded.promise;
  equal(fetchImpl.mock.callCount(), 1);
});

test("upstream and adapter abort reach stalled response reads on both delivery and upload", async (t) => {
  for (const local of [false, true]) {
    for (const media of [false, true]) {
      const cancel = new AbortController();
      const started = Promise.withResolvers();
      const discarded = Promise.withResolvers();
      const fetchImpl = t.mock.fn(
        (_url, init) =>
          new Response(
            new ReadableStream(
              {
                pull() {
                  started.resolve(init.signal);
                },
                cancel: discarded.resolve,
              },
              { highWaterMark: 0 },
            ),
            { status: media ? 200 : 201 },
          ),
      );
      const deps = options(fetchImpl, { signal: cancel.signal });
      const bytes = Buffer.from([255, 216, 255, 217]);
      const result = media
        ? createAuthenticatedXMedia(dispatch, deps).upload(
            asset(bytes, "image/jpeg"),
            bytes,
          )
        : adapter(deps).sendCanonicalMessage(message);
      const signal = await started.promise;
      if (local) t.mock.timers.tick(config.timeoutMs);
      else cancel.abort(new Error("private"));
      await rejects(result, media ? mediaUnknown : unknown);
      equal(signal.aborted, true);
      await discarded.promise;
      equal(fetchImpl.mock.callCount(), 1);
    }
  }
});

test("neither a mutable factory input nor a resolver can replace the pinned revision", async (t) => {
  const fetchImpl = t.mock.fn(accepted);
  const snapshot = structuredClone(grant);
  let received;
  const x = adapter(
    options(fetchImpl, {
      grant: snapshot,
      async resolveAccess(expected) {
        received = expected.revision;
        expected.revision = "replacement";
        return { ...current, ...expected };
      },
    }),
  );
  snapshot.revision = "replacement";
  await rejects(x.sendCanonicalMessage(message), unknown);
  equal(received, "rev");
  equal(fetchImpl.mock.callCount(), 0);
});

for (const misdirected of [false, true]) {
  const status = misdirected ? 421 : 201;
  test(`native fetch dispatches a JSON DM once on HTTP ${status}`, async (t) => {
    const { calls, reply } = mockXDispatcher(t);
    const path = "/2/dm_conversations/with/22/messages";
    reply(path, status, {
      data: { dm_event_id: "91", dm_conversation_id: "10-22" },
    });
    const read = t.mock.fn(resolveAccess);
    const result = adapter(
      options(undefined, { resolveAccess: read }),
    ).sendCanonicalMessage(message);
    if (misdirected) await rejects(result, unknown);
    else equal((await result).externalId, "91");
    deepEqual(calls, [["POST", path]]);
    equal(read.mock.callCount(), 1);
  });

  const finalizeStatus = misdirected ? 421 : 200;
  test(`native fetch dispatches bodyless finalize once on HTTP ${finalizeStatus}`, async (t) => {
    const { calls, reply } = mockXDispatcher(t);
    const init = "/2/media/upload/initialize";
    const append = "/2/media/upload/44/append";
    const finalize = "/2/media/upload/44/finalize";
    reply(init, 200, { data: receipt });
    reply(append, 200, { data: { expires_at: now / 1000 + 45 } });
    reply(finalize, finalizeStatus, {
      data: {
        ...receipt,
        processing_info: { state: "succeeded" },
      },
    });
    const read = t.mock.fn(resolveAccess);
    const media = createAuthenticatedXMedia(
      dispatch,
      options(undefined, { resolveAccess: read }),
    );
    const bytes = Buffer.from("0000ftypmp42");
    const result = media.upload(asset(bytes, "video/mp4"), bytes);
    if (misdirected) await rejects(result, mediaUnknown);
    else equal((await result).state, "ready");
    deepEqual(calls, [
      ["POST", init],
      ["POST", append],
      ["POST", finalize],
    ]);
    equal(read.mock.callCount(), 3);
  });
}

test("send-only X configuration has no signing key and accepts only direct text targets", async () => {
  const { deps, verify } = wire(accepted());
  const outbound = {
    ...binding,
    sendOnly: true,
    access: {
      ...access,
      subscribedEventTypes: ["dm.received", "post.mention.create"],
    },
  };
  const x = createAuthenticatedXAdapter(outbound, deps);
  equal(await x.verifyWebhook({}, new Headers()), false);
  await rejects(x.normalizeWebhookEvents({}, new Headers()), denied);
  for (const target of [
    mention,
    { ...direct, mediaId: "42" },
    { peerId: "22", route: { kind: "mention-to-dm", postId: "87" } },
  ])
    throws(
      () =>
        createAuthenticatedXAdapter(
          { ...outbound, access: { ...outbound.access, target } },
          deps,
        ),
      denied,
    );
  throws(
    () => createAuthenticatedXAdapter({ ...outbound, access }, deps),
    denied,
  );
  throws(
    () =>
      createAuthenticatedXAdapter(
        { ...outbound, signing: config.signing },
        deps,
      ),
    denied,
  );
  await x.sendCanonicalMessage(message);
  verify([[dm, "POST", { text: message.text }]]);
});
