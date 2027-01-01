import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { SmsSetupProps } from "../app/channels/SmsSetup";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { SMS_PROVIDER_IDS } from "../packages/core/src/sms.ts";

const vite = await createServer({
  appType: "custom",
  configFile: false,
  logLevel: "error",
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  oxc: { jsx: { runtime: "automatic" } },
});
after(() => vite.close());
const { I18nProvider } = await vite.ssrLoadModule("/app/I18nProvider.tsx");
const { SmsSetup } = await vite.ssrLoadModule("/app/channels/SmsSetup.tsx");
const { parseSmsForm, submitSms, stageReceipt } = (await vite.ssrLoadModule(
  "/app/channels/sms-setup.ts",
)) as typeof import("../app/channels/sms-setup");
const { smsPresetIdentities } = await vite.ssrLoadModule(
  "/packages/connectors/src/sms-presets.ts",
);
const stage = {
  connectionId: "44000000-0000-4000-8000-000000000012",
  version: 1,
};
const active = { ...stage, version: 3, state: "ACTIVE" } as const;
const props: SmsSetupProps = {
  workspaceKey: "one",
  access: {
    workspaceKey: "one",
    provider: "sms",
    authorized: true,
    revision: "revision",
  },
  mutationHeaders: {},
  onStage: async () => stage,
  onRecover: async () => stage,
  onActivate: async () => active,
  onChanged: () => {},
};
function render(overrides: Partial<SmsSetupProps>, locale: "ar" | "en" = "en") {
  return renderToStaticMarkup(
    createElement(
      I18nProvider,
      {
        locale,
        messages: getMessages(locale),
        renderedAt: 0,
      },
      createElement(SmsSetup, { ...props, ...overrides }),
    ),
  );
}

test("only the current authorized SMS slot with complete actions renders", () => {
  for (const overrides of [
    { workspaceKey: "other" },
    { access: undefined },
    { onStage: undefined },
    { onRecover: undefined },
    { onActivate: undefined },
    { onChanged: undefined },
    ...[
      { authorized: false },
      { revision: " " },
      { provider: "webchat" },
      { unknown: 1 },
    ].map((value) => ({
      access: { ...props.access, ...value } as SmsSetupProps["access"],
    })),
  ])
    assert.equal(render(overrides), "");
  const en = render({});
  assert.match(en, /Verify and connect/);
  assert.match(render({}, "ar"), /التحقق والربط/);
  assert.match(en, /type="password"/);
  assert.doesNotMatch(en, /secret:\/\/|https?:\/\//);
  for (const { id, name } of Object.values(smsPresetIdentities) as {
    id: string;
    name: string;
  }[])
    assert.ok(
      en
        .replaceAll(' selected=""', "")
        .includes('value="' + id + '">' + name + "</option>"),
    );
});

const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;
const token = "synthetic-send-token";
const hmacKey = "synthetic-callback-key";
const apiKey = "test0001";
const accountSid = "AC" + "1".repeat(32);
const keyId = "webhooks_sharedkey_" + "a".repeat(26);
const sender = "+12025550123";
const name = "الدعم";
function parse(provider: string, values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    name,
    sender: "+1 202-555-0123",
    token,
    ...values,
  }))
    data.set(key, value);
  return parseSmsForm(data, provider);
}
function valid(provider: string, values: Record<string, string>) {
  const parsed = parse(provider, values);
  assert.ok("selection" in parsed);
  return parsed;
}
test("exact native settings and write-only material for all three presets", () => {
  for (const [provider, values, configuration, credentials] of [
    [twilio, { accountSid }, { sender, accountSid }, { token }],
    [
      twilio,
      {
        accountSid,
        keyId,
        algorithm: "HMAC_SHA256",
        hmacKey,
        keywords: "أوقف\nNO MORE",
      },
      {
        sender,
        accountSid,
        signing: { keyId, algorithm: "HMAC_SHA256" },
        additionalOptOutKeywords: ["أوقف", "NO MORE"],
      },
      { token, hmacKey },
    ],
    [
      vonage,
      { apiKey, hmacKey, keywords: "أوقف" },
      {
        sender,
        signedWebhooks: "HMAC_SHA256",
        additionalOptOutKeywords: ["أوقف"],
      },
      { token, apiKey, hmacKey },
    ],
    [
      unifonic,
      { accountId: "example", senderId: "Example", hmacKey },
      { sender, accountId: "example", senderId: "Example" },
      { token, hmacKey },
    ],
  ] as const) {
    const parsed = valid(provider, values);
    assert.deepEqual(parsed.selection, { provider, name });
    assert.deepEqual(parsed.request(stage), {
      provider,
      connectionId: stage.connectionId,
      expectedVersion: 1,
      configuration,
      credentials,
    });
    assert.equal(
      JSON.stringify(parsed),
      JSON.stringify({ selection: { provider, name } }),
    );
  }
});

test("invalid values and credential copies stay out of staging and recovery", () => {
  for (const [provider, values, field] of [
    [twilio, { accountSid, name: "Alerts " + token }, "name"],
    [twilio, { accountSid, sender: "02025550123" }, "sender"],
    [twilio, { accountSid, algorithm: "HMAC_SHA1", keyId }, "hmacKey"],
    [twilio, { accountSid, keywords: "توقف\n" + token }, "keywords"],
    [twilio, { accountSid, keywords: "a\n".repeat(65) }, "keywords"],
    [vonage, { apiKey, hmacKey: token }, "hmacKey"],
    [vonage, { apiKey: "123", hmacKey }, "apiKey"],
    [
      vonage,
      { apiKey, hmacKey, sender: "+1 202-555-0123", name: apiKey },
      "name",
    ],
    [
      unifonic,
      { accountId: "test", senderId: "invalid!", hmacKey },
      "senderId",
    ],
  ] as const) {
    const parsed = parse(provider, values);
    assert.ok("fields" in parsed);
    assert.deepEqual([...parsed.fields], [field]);
  }
});

test("lost stage retains only original selection and operation ID, never retries", async () => {
  const calls: string[] = [];
  const signal = new AbortController().signal;
  const parsed = valid(vonage, { apiKey, hmacKey });
  const setup = {
    ...props,
    onStage: async () => {
      calls.push("stage");
      throw new Error(token);
    },
    onActivate: async () => {
      calls.push("activate");
      return active;
    },
  };
  const result = await submitSms(setup, parsed, undefined, signal);
  assert.ok(result?.phase === "lost");
  assert.match(result.input.operationId, /^[0-9a-f-]{36}$/u);
  assert.deepEqual(result.input, {
    provider: vonage,
    name,
    operationId: result.input.operationId,
  });
  assert.deepEqual(calls, ["stage"]);
  assert.deepEqual(await submitSms(setup, parsed, stage, signal), {
    phase: "active",
  });
  assert.deepEqual(calls, ["stage", "activate"]);
});

test("bad receipts and a workspace switch cannot pass the activation boundary", async () => {
  const parsed = valid(twilio, { accountSid });
  let attempts = 0;
  const controller = new AbortController();
  const setup = {
    ...props,
    onActivate: async () => {
      attempts++;
      return active;
    },
  };
  for (const receipt of [
    { ...stage, version: 2 },
    { ...stage, token },
    { ...stage, connectionId: "invalid" },
  ]) {
    assert.equal(stageReceipt.safeParse(receipt).success, false);
    const result = await submitSms(
      { ...setup, onStage: async () => receipt },
      parsed,
      undefined,
      controller.signal,
    );
    assert.equal(result?.phase, "lost");
  }
  await submitSms(
    {
      ...setup,
      onStage: async () => {
        controller.abort();
        return stage;
      },
    },
    parsed,
    undefined,
    controller.signal,
  );
  assert.equal(attempts, 0);
});

test("only the committed version for this connection can confirm activation", async () => {
  const parsed = valid(twilio, { accountSid });
  for (const response of [
    { ...active, token },
    { ...active, version: 1 },
    { ...active, version: 2 },
    { ...active, version: 4 },
    { ...active, state: "PROVISIONING" },
    { ...active, connectionId: crypto.randomUUID() },
    null,
  ]) {
    const outcome = await submitSms(
      { ...props, onActivate: async () => response as typeof active },
      parsed,
      undefined,
      new AbortController().signal,
    );
    assert.deepEqual(outcome, { phase: "uncertain" });
  }
});
