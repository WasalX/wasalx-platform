import { deepEqual, equal, rejects, throws } from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { createXAdapter } from "../services/connector-worker/dist/packages/connectors/src/x/index.js";
import { createInstagramAdapter } from "../services/connector-worker/dist/packages/connectors/src/instagram/index.js";
import { createSlackAdapter } from "../services/connector-worker/dist/packages/connectors/src/slack/index.js";
import { TelegramAdapter } from "../services/connector-worker/dist/packages/connectors/src/telegram/index.js";
import { normalizeAudience } from "../services/connector-worker/dist/services/connector-worker/src/inbound-audience.js";
import {
  inboundEvidence,
  hasVerifiedDirectAudience,
} from "../packages/core/src/canonical-audience.ts";

const scope = { tenantId: "tenant", connectionId: "conn" };
const secret = "synthetic-signing-fixture";
const time = 1710000000;
const text = "synthetic";
const sign = (raw, format = "hex") =>
  createHmac("sha256", secret).update(raw).digest(format);

function inconsistent(message) {
  return { normalizeWebhookEvents: async () => [{ type: "MESSAGE", message }] };
}

function route(provider, providerConnectionId = "10", installation) {
  return {
    ...scope,
    provider,
    providerConnectionId,
    channelType: provider.toUpperCase(),
    revisionId: "revision",
    configuration: { installation },
  };
}

test("signed X DMs and mentions from one peer retain separate event domains", async () => {
  const b = route("x");
  const adapter = createXAdapter({
    ...scope,
    accountId: "10",
    signing: { kind: "oauth2", secret },
    access: {
      mode: "approved",
      meteredApproved: true,
      subscriptionVerified: true,
      scopes: ["tweet.read", "users.read", "dm.read", "tweet.write"],
    },
  });
  const raw = Buffer.from(`{
    "for_user_id":"10",
    "direct_message_events":[{"type":"message_create","id":"87","created_timestamp":"1710000000000",
      "message_create":{"sender_id":"22","target":{"recipient_id":"10"},"message_data":{"text":"DM"}}}],
    "tweet_create_events":[{"id_str":"87","user":{"id_str":"22","protected":false},"text":"Mention",
      "timestamp_ms":"1710000000000","entities":{"user_mentions":[{"id_str":"10"}]}}]
  }`);
  const headers = new Headers({
    "x-twitter-webhooks-signature-oauth2": "sha256=" + sign(raw, "base64"),
  });
  const [dm, mention] = await normalizeAudience(b, adapter, raw, headers);
  equal(dm.source, "X_DM");
  equal(mention.source, "X_MENTION");
  const proof = inboundEvidence(b, dm.message, dm.source);
  const other = inboundEvidence(b, mention.message, mention.source);
  equal(proof.direct, true);
  equal(other.direct, false);
  equal(proof.event.equals(other.event), false);
  await rejects(normalizeAudience(b, adapter, raw, new Headers()));
  const otherAccount = { ...b, providerConnectionId: "33" };
  await rejects(normalizeAudience(otherAccount, adapter, raw, headers));
  for (const changed of [
    { conversationId: mention.message.conversationId },
    { sender: { type: "EXTERNAL_ID", value: "33" } },
    { recipients: [...dm.message.recipients, dm.message.sender] },
    { metadata: { simulation: true } },
    { threadExternalId: "42" },
    { commentId: "42" },
    { externalId: "88" },
    { direction: "OUTBOUND" },
  ]) {
    const message = { ...dm.message, ...changed };
    const invalid = inconsistent(message);
    await rejects(normalizeAudience(b, invalid, raw, headers), /Unverified/);
  }
  throws(() =>
    inboundEvidence({ ...b, provider: "unknown" }, dm.message, dm.source),
  );
  equal(await hasVerifiedDirectAudience({}, { ...b, provider: "waha" }), false);
});

test("Instagram direct and comment hashes bind the same peer to separate conversations", async () => {
  const b = route("instagram");
  const adapter = createInstagramAdapter({
    ...scope,
    accountId: "10",
    authMode: "INSTAGRAM_LOGIN",
    graphVersion: "v27.0",
    secretRef: "secret://tenant/connections/conn/meta",
    resolveSecret: async () => ({ appSecret: secret }),
    authorizeAndSend: async () => {},
  });
  const raw = Buffer.from(`{"object":"instagram","entry":[{
    "id":"10","time":1710000000,
    "changes":[{"field":"comments","value":{"id":"71","media":{"id":"999"},"from":{"id":"22"},"text":"public"}}],
    "messaging":[{"sender":{"id":"22"},"recipient":{"id":"10"},"timestamp":1710000000,
      "message":{"mid":"direct","text":"DM"}}]
  }]}`);
  const headers = new Headers({ "x-hub-signature-256": "sha256=" + sign(raw) });
  const events = await normalizeAudience(b, adapter, raw, headers);
  deepEqual(
    events.map((e) => e.source),
    ["INSTAGRAM_COMMENT", "INSTAGRAM_DM"],
  );
  for (const field of ["connectionId", "tenantId", "providerConnectionId"])
    await rejects(
      normalizeAudience({ ...b, [field]: "other" }, adapter, raw, headers),
    );
  const { message } = events[0];
  const fake = {
    ...message,
    type: "TEXT",
    commentId: undefined,
    threadExternalId: undefined,
    metadata: { direct: true, chatType: "DIRECT" },
  };
  await rejects(normalizeAudience(b, inconsistent(fake), raw, headers));
});

test("Slack requires the signed IM type and channel, team, app and sender to agree", async () => {
  const installation = { teamId: "T1", appId: "A1", botUserId: "U1" };
  const b = route("slack", "U1", installation);
  const adapter = createSlackAdapter({
    installation: { ...scope, ...installation },
    now: () => time,
    credentialsFor: (ctx) => ({
      ...ctx,
      signingSecret: secret,
      botToken: "synthetic",
    }),
  });
  async function classify(channel, channel_type, extra = {}) {
    const event = {
      type: "message",
      channel,
      channel_type,
      user: "U2",
      text,
      ts: "1710000000.001000",
    };
    const body = {
      type: "event_callback",
      team_id: "T1",
      api_app_id: "A1",
      event_id: "Ev1",
      event,
      ...extra,
    };
    const raw = Buffer.from(JSON.stringify(body));
    const headers = new Headers({
      "x-slack-request-timestamp": String(time),
      "x-slack-signature": "v0=" + sign(`v0:${time}:${raw}`),
    });
    return (await normalizeAudience(b, adapter, raw, headers))[0].source;
  }
  equal(await classify("D1", "im"), "SLACK_IM");
  equal(
    await classify("C1", "channel", { metadata: { direct: true } }),
    "SLACK_CHANNEL",
  );
  for (const args of [
    ["D1"],
    ["C1", "im"],
    ["D1", "channel"],
    ["D1", "im", { is_ext_shared_channel: true }],
  ])
    await rejects(classify(...args), /Unverified/);
});

test("Telegram requires authenticated private chat and matching sender, rejects channel updates", async () => {
  const b = route("telegram", "123", { botId: "123" });
  const key = "s".repeat(43);
  const adapter = new TelegramAdapter({
    canonicalContext: scope,
    connectionContextFor: () => scope,
    credentialsFor: () => ({
      ...scope,
      botToken: "secret://bot",
      webhookSecretToken: "secret://key",
    }),
    resolveSecret: () => key,
  });
  async function classify(id, type, token = key, kind = "message") {
    const message = {
      message_id: 12,
      date: time,
      chat: { id, type },
      from: { id: 45 },
      text,
      metadata: { direct: true },
    };
    const raw = Buffer.from(JSON.stringify({ update_id: 99, [kind]: message }));
    const headers = new Headers({ "X-Telegram-Bot-Api-Secret-Token": token });
    return (await normalizeAudience(b, adapter, raw, headers))[0].source;
  }
  equal(await classify(45, "private"), "TELEGRAM_PRIVATE");
  equal(await classify(-45, "supergroup"), "TELEGRAM_GROUP");
  await rejects(classify(46, "private"));
  await rejects(classify(45, "group"));
  await rejects(classify(45, "private", "wrong"));
  await rejects(classify(-45, "channel", key, "channel_post"));
});
