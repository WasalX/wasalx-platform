import assert from "node:assert/strict";
import test from "node:test";
import { createSlackMediaDownloader } from "../services/connector-worker/dist/packages/connectors/src/slack/inbound-media.js";
import { createTelegramMediaDownloader } from "../services/connector-worker/dist/packages/connectors/src/telegram/inbound-media.js";

const scope = {
  tenantId: "be53aaa0-a739-4a11-8adc-8ed50a202a6a",
  connectionId: "bf196d98-07cf-46ba-9e53-d82cd05cf93a",
};
const revision = "5d158065-b8c7-47ca-978b-7d50a9422d78";
const ts = "1700000000.000002";
const thread = "1700000000.000001";
const slackUrl =
  "https://files.slack.com/files-pri/T01-F02/download/report.pdf";
const bytes = new TextEncoder().encode("%PDF-");
const pdf = "application/pdf";
const providers = ["slack", "telegram"];
const publicAddress = { address: "1.1.1.1", family: 4 };
const invalid = { code: "INBOUND_MEDIA_INVALID", retryable: false };

function fixture(provider) {
  const slack = provider === "slack";
  const factory = slack
    ? createSlackMediaDownloader
    : createTelegramMediaDownloader;
  const identity = slack
    ? { teamId: "T01", appId: "A01", botUserId: "U01" }
    : { botId: "123" };
  const secretReference = `secret://${scope.tenantId}/connections/${scope.connectionId}/${provider}/${revision}`;
  const config = { ...scope, ...identity, secretReference };
  const credential = slack
    ? { accessToken: "xoxb-synthetic-fixture" }
    : { accessToken: "123:synthetic_fixture", hmacKey: "a".repeat(43) };
  const id = slack ? "Ev01" : "1234";
  const conversationId = slack ? "C01" : "-987";
  const attachment = {
    type: slack ? "FILE" : "DOCUMENT",
    providerMediaId: slack ? "F02" : "abc_12-A",
    mimeType: pdf,
    fileName: slack ? "report.pdf" : "تقرير.pdf",
  };
  const message = {
    id,
    provider,
    conversationId,
    direction: "INBOUND",
    externalId: slack ? ts : "123",
    sender: { type: "EXTERNAL_ID", value: slack ? "U02" : "456" },
    recipients: [{ type: "EXTERNAL_ID", value: conversationId }],
    sentAt: "2026-01-01T00:00:00Z",
    type: "MEDIA",
    mediaAttachments: [attachment],
    ...(slack ? { threadExternalId: thread } : {}),
    metadata: {
      eventKind: "MESSAGE",
      eventId: id,
      ...(slack ? { teamId: "T01", channelId: conversationId } : {}),
    },
  };
  const row = { ...scope, ...identity, message };
  const key = { ...scope, messageId: id, attachmentIndex: 0 };
  const file = slack
    ? {
        id: "F02",
        mode: "hosted",
        is_external: false,
        file_access: "visible",
        mimetype: pdf,
        size: bytes.length,
        shares: {
          private: { C01: [{ ts, thread_ts: thread, team_id: "T01" }] },
        },
        url_private_download: slackUrl,
      }
    : {
        file_id: attachment.providerMediaId,
        file_unique_id: "unique",
        file_path: "documents/file_1.pdf",
        file_size: bytes.length,
      };
  const metadata = slack ? { ok: true, file } : { ok: true, result: file };
  const auth = { bot_id: "B01", ok: true, user_id: "U01", team_id: "T01" };
  const responses = [
    ...(slack ? [() => Response.json(auth)] : []),
    () => Response.json(metadata),
    () => new Response(bytes, { headers: { "content-type": pdf } }),
  ];
  const calls = [],
    credentials = [],
    reads = [];
  const deps = {
    loadAdmittedMessage: async (input) => {
      reads.push(input);
      return row;
    },
    resolve: async (...args) => {
      credentials.push(args);
      return credential;
    },
    resolveDns: async () => [publicAddress],
    fetchImpl: async (url, init) => {
      calls.push({ url: url.href, ...init });
      return responses.shift()();
    },
  };
  const run = () => factory(config, deps)(key);
  return {
    run,
    key,
    config,
    row,
    message,
    attachment,
    file,
    auth,
    credential,
    calls,
    credentials,
    reads,
    responses,
    deps,
  };
}

for (const provider of providers) {
  test(`${provider} retrieves only the selected admitted attachment for later scanning`, async () => {
    const {
      run,
      config,
      message,
      attachment,
      calls,
      credentials,
      reads,
      key,
      credential,
    } = fixture(provider);
    const slack = provider === "slack";
    if (slack) {
      message.mediaAttachments.unshift({
        ...attachment,
        providerMediaId: "F01",
      });
      key.attachmentIndex = 1;
    }
    assert.deepEqual(await run(), {
      bytes,
      mimeType: pdf,
      filename: attachment.fileName,
    });
    const ref = config.secretReference;
    assert.deepEqual(credentials, [
      [ref, { kind: "exact", expectedReference: ref }],
    ]);
    assert.deepEqual(reads, [{ ...scope, messageId: message.id }]);
    const token = credential.accessToken;
    assert.deepEqual(
      calls.map((call) => call.url),
      slack
        ? [
            "https://slack.com/api/auth.test",
            "https://slack.com/api/files.info",
            slackUrl,
          ]
        : [
            `https://api.telegram.org/bot${token}/getFile`,
            `https://api.telegram.org/file/bot${token}/documents/file_1.pdf`,
          ],
    );
    assert.equal(
      calls.at(-2).body.toString(),
      slack ? "file=F02" : "file_id=abc_12-A",
    );
    for (const call of calls) {
      assert.equal(call.method, call === calls.at(-1) ? "GET" : "POST");
      assert.equal(
        call.headers.authorization,
        slack ? `Bearer ${token}` : undefined,
      );
      assert.equal(call.redirect, "error");
      assert.equal(call.credentials, "omit");
      assert.equal(call.dispatcher.destroyed, true);
      assert.equal(call.signal, calls[0].signal);
    }
  });
  test(`${provider} checks admission, scope, identity and canonical IDs before credentials`, async () => {
    for (const mutate of [
      (f) => (f.key.tenantId = revision),
      (f) => (f.key.connectionId = revision),
      (f) => (f.key.providerMediaId = "F02"),
      (f) => (f.key.attachmentIndex = 1),
      (f) => (f.row.tenantId = revision),
      (f) => (f.row.connectionId = revision),
      (f) => (f.row[provider === "slack" ? "appId" : "botId"] = "999"),
      (f) => (f.message.direction = "OUTBOUND"),
      (f) => (f.message.metadata.eventKind = ["MESSAGE"]),
      (f) => (f.row.secretReference = "other"),
      (f) => (f.row.provider = "other"),
      (f) => (f.message.provider = "other"),
      (f) => (f.message.metadata.tenantId = revision),
      (f) => (f.message.id = "different"),
      (f) => (f.attachment.url = "https://example.org/file"),
      (f) => (f.attachment.providerMediaId = "https://example.org"),
      (f) =>
        (f.attachment.providerMediaId = " " + f.attachment.providerMediaId),
      (f) => (f.attachment.metadata = { connectionId: revision }),
      (f) => (f.attachment.mimeType = "text/html"),
      (f) => (f.attachment.sizeBytes = 0),
      (f) => (f.attachment.sizeBytes = 25_000_001),
    ]) {
      const f = fixture(provider);
      mutate(f);
      await assert.rejects(f.run, invalid, String(mutate));
      assert.equal(f.credentials.length, 0);
      assert.equal(f.calls.length, 0);
    }
  });
  test(`${provider} rejects malformed limits and foreign or non-staged references`, () => {
    const f = fixture(provider);
    for (const timeoutMs of [0, NaN, 1_000.5, 60_001, Infinity, "1000", null]) {
      f.deps.timeoutMs = timeoutMs;
      assert.throws(f.run, invalid);
    }
    delete f.deps.timeoutMs;
    const ref = f.config.secretReference;
    for (const secret of [
      ref + "/more",
      ref.replace(scope.tenantId, revision),
      ref.replace(provider, "other"),
      ref.slice(0, -1),
    ]) {
      f.config.secretReference = secret;
      assert.throws(f.run, invalid);
    }
  });
  test(`${provider} pins only public answers on every hop and rejects redirects`, async () => {
    const last = provider === "slack" ? 2 : 1;
    for (let i = 0; i <= last; i++) {
      const f = fixture(provider);
      f.deps.resolveDns = async () =>
        f.calls.length === i
          ? [publicAddress, { address: "::1", family: 6 }]
          : [publicAddress];
      await assert.rejects(f.run, invalid);
      assert.equal(f.calls.length, i);
      const g = fixture(provider);
      g.responses[i] = () => Response.redirect("https://example.org");
      await assert.rejects(g.run, invalid);
      assert.equal(g.calls.length, i + 1);
    }
  });
  test(`${provider} bounds streamed and declared sizes and requires consistent MIME`, async () => {
    for (const [body, headers] of [
      [bytes.slice(1), {}],
      [new Uint8Array(6), {}],
      [null, {}],
      [bytes, { "content-type": "text/html" }],
      [bytes, { "content-length": "5e0" }],
      [bytes, { "content-length": "4" }],
      [bytes, { "content-encoding": "gzip" }],
    ]) {
      const f = fixture(provider);
      f.responses[f.responses.length - 1] = () =>
        new Response(body, { headers: { "content-type": pdf, ...headers } });
      await assert.rejects(f.run, invalid);
    }
    const f = fixture(provider);
    f.responses[0] = () =>
      new Response(new Uint8Array(256_001), {
        headers: { "content-type": "application/json" },
      });
    await assert.rejects(f.run, invalid);
    assert.equal(f.calls.length, 1);
  });
  test(`${provider} sanitizes exceptions from all dependencies`, async () => {
    for (const method of [
      "resolve",
      "resolveDns",
      "loadAdmittedMessage",
      "fetchImpl",
    ]) {
      const f = fixture(provider);
      f.deps[method] = async () => {
        throw Error(
          [f.credential.accessToken, slackUrl, f.attachment.fileName].join("/"),
        );
      };
      await assert.rejects(f.run, (error) => {
        assert.equal(error.message, "Inbound media could not be verified");
        assert.equal(error.cause, undefined);
        assert.doesNotMatch(
          JSON.stringify(error) + error.stack,
          /synthetic|files\.slack|report|تقرير/u,
        );
        return true;
      });
    }
  });
}

test("Slack requires an authenticated workspace, matching share and accessible hosted object", async () => {
  for (const patch of [
    { id: "F03" },
    { mode: "external" },
    { is_external: true },
    { external_type: "dropbox" },
    { file_access: "check_file_info" },
    { is_tombstoned: true },
    { external_url: slackUrl },
    { size: "5" },
    { size: 25_000_001 },
    { mimetype: "image/jpeg" },
    { shares: {} },
    ...[{ ts: "1.1" }, { team_id: "T02" }, { thread_ts: "1.1" }].map(
      (change) => ({
        shares: { public: { C01: [{ ts, thread_ts: thread, ...change }] } },
      }),
    ),
  ]) {
    const f = fixture("slack");
    Object.assign(f.file, patch);
    await assert.rejects(f.run, invalid);
    assert.equal(f.calls.length, 2);
  }
  const f = fixture("slack");
  f.auth.user_id = "U02";
  await assert.rejects(f.run, invalid);
  assert.equal(f.calls.length, 1);
  const otherApp = fixture("slack");
  otherApp.auth.app_id = "A02";
  await assert.rejects(otherApp.run, invalid);
  assert.equal(otherApp.calls.length, 1);
});

test("Slack never forwards its bearer to another destination or ambiguous path", async () => {
  for (const [from, to] of [
    ["files.slack.com", "files.slack.com.example.org"],
    ["files.", "user@files."],
    ["https", "http"],
    ["T01", "T02"],
    ["F02", "F03"],
    ["download", "preview"],
    ["report", "../download/report"],
    ["report", "a%2fb"],
    ["report", "%252e%252e"],
    ["report", "a\\b"],
    ["pdf", "pdf?"],
    ["pdf", "pdf#x"],
  ]) {
    const f = fixture("slack");
    f.file.url_private_download = slackUrl.replace(from, to);
    await assert.rejects(f.run, invalid);
    assert.equal(f.calls.length, 2);
  }
});

test("Telegram binds bot, file identity, cloud API limit and path", async () => {
  const wrong = fixture("telegram");
  wrong.credential.accessToken = "456:synthetic_fixture";
  await assert.rejects(wrong.run, invalid);
  assert.equal(wrong.calls.length, 0);
  for (const change of [
    { file_id: "another" },
    { file_unique_id: null },
    { file_size: 20_000_001 },
    { file_size: 1.5 },
    ...[
      "../file_1",
      "documents/../file_1",
      "documents/file_1?",
      "documents/%2F",
      "photos/file_1.jpg",
      "https://example.org",
      "/tmp/file_1",
    ].map((file_path) => ({ file_path })),
  ]) {
    const f = fixture("telegram");
    Object.assign(f.file, change);
    await assert.rejects(f.run, invalid);
    assert.equal(f.calls.length, 1);
  }
});

test("Telegram photos and voice without declared MIME retain a bounded type", async () => {
  for (const [type, path, mimeType] of [
    ["IMAGE", "photos/file_3.jpg", "image/jpeg"],
    ["AUDIO", "voice/file_4.oga", "audio/ogg"],
  ]) {
    const f = fixture("telegram");
    f.attachment.type = type;
    delete f.attachment.fileName;
    delete f.attachment.mimeType;
    if (type === "AUDIO") f.attachment.metadata = { voice: true };
    f.file.file_path = path.replace(/\.\w+$/u, ".exe");
    await assert.rejects(f.run, invalid);
    assert.equal(f.calls.length, 1);
    f.responses.unshift(() => Response.json({ ok: true, result: f.file }));
    f.file.file_path = path;
    const media =
      type === "IMAGE"
        ? Uint8Array.of(255, 216, 255, 224, 0)
        : new TextEncoder().encode("OggS!");
    f.responses[1] = () =>
      new Response(media, {
        headers: { "content-type": "application/octet-stream" },
      });
    assert.deepEqual(await f.run(), {
      bytes: media,
      filename: "attachment",
      mimeType,
    });
  }
});

test("DNS falls within the total deadline and late answers cannot send credentials", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture("slack");
  const dns = Promise.withResolvers(),
    started = Promise.withResolvers();
  f.deps.resolveDns = () => {
    started.resolve();
    return dns.promise;
  };
  const pending = f.run();
  await started.promise;
  t.mock.timers.tick(20_000);
  await assert.rejects(pending, {
    code: "INBOUND_MEDIA_UNAVAILABLE",
    retryable: true,
  });
  dns.resolve([publicAddress]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.calls.length, 0);
});
