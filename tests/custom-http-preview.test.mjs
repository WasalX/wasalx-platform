import assert from "node:assert/strict";
import test from "node:test";
import {
  mapInbound,
  prepareOutbound,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/mapping.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";
import {
  PREVIEW_MAX_BYTES,
  previewCustomHttpMapping,
} from "../services/connector-worker/dist/packages/connectors/src/custom-http/preview.js";

const preview = (direction, draft, sample) =>
  previewCustomHttpMapping(
    direction,
    JSON.stringify(draft),
    JSON.stringify(sample),
  );

test("both directions match the runtime for every starter preset", () => {
  const inbound = {
    Body: "hello",
    MessageSid: "event",
    From: "sender",
    To: "recipient",
    messageId: "event",
    text: "hello",
    msisdn: "sender",
    id: "event",
    body: "hello",
    sender: { id: "sender" },
    event: {
      id: "event",
      message: { text: "hello" },
      sender: { id: "sender" },
    },
  };
  const outbound = {
    text: "مرحبا",
    participantPhone: "phone",
    participantId: "sender",
  };
  for (const preset of Object.values(customHttpPresets)) {
    assert.deepEqual(preview("inbound", preset, inbound), {
      ok: true,
      value: mapInbound(preset, inbound),
    });
    assert.deepEqual(preview("outbound", preset, outbound), {
      ok: true,
      value: prepareOutbound(preset, outbound, "preview").body,
    });
  }
});

test("an unfinished draft uses mapped defaults, nested keys and escaped tokens", () => {
  const draft = {
    mappings: {
      inbound: [
        { source: "/items/0/a~1b/~0", target: "/media/type", required: true },
        { source: "/missing", target: "/media/fileName", default: "file" },
      ],
      outbound: [{ source: "/text", target: "/item/a~1b" }],
    },
  };
  assert.deepEqual(
    preview("inbound", draft, { items: [{ "a/b": { "~": "image" } }] }),
    {
      ok: true,
      value: { media: { type: "image", fileName: "file" } },
    },
  );
  assert.deepEqual(preview("outbound", draft, { text: "value" }), {
    ok: true,
    value: { item: { "a/b": "value" } },
  });
});

test("outbound preview renders the body with canonical and mapped data only", () => {
  const draft = {
    auth: { token: "secret://test/hidden" },
    mappings: { outbound: [{ source: "/text", target: "/item/a~1b" }] },
    outbound: {
      url: "private transport endpoint",
      headers: { Authorization: "{{/__proto__}}" },
      body: [
        "{{/payload/item/a~1b}}",
        "{{/text}}",
        "{{/auth/token}}",
        "{{/outbound/url}}",
        "{{/headers/Authorization}}",
      ],
    },
  };
  assert.deepEqual(
    preview("outbound", draft, { text: "ok", payload: "overridden" }),
    {
      ok: true,
      value: ["ok", "ok", "", "", ""],
    },
  );
  draft.outbound.body = "secret://test/hidden";
  assert.deepEqual(preview("outbound", draft, {}), {
    ok: false,
    code: "INVALID_MAPPING",
  });
});

test("diagnostics never reflect the draft, sample, exception, or pointer", () => {
  const draft = {
    mappings: {
      inbound: [{ source: "/private", target: "/text", required: true }],
    },
  };
  const json = JSON.stringify(draft);
  for (const [direction, config, sample, code] of [
    ["inbound", "private", "{}", "INVALID_DRAFT"],
    ["inbound", json, "private", "INVALID_SAMPLE"],
    ["inbound", json, '{"private":1e999}', "INVALID_SAMPLE"],
    ["inbound", json, '{"value":"private"}', "MISSING_REQUIRED"],
    ["invalid", json, "{}", "INVALID_DRAFT"],
    [
      "outbound",
      '{"mappings":{},"outbound":{"body":"{{/constructor/private}}"}}',
      "{}",
      "INVALID_MAPPING",
    ],
  ])
    assert.deepEqual(previewCustomHttpMapping(direction, config, sample), {
      ok: false,
      code,
    });
});

test("preview enforces the same depth, count, path and overlap constraints as publication", () => {
  const rule = { source: "/text", target: "/box/item" };
  for (const draft of [
    { mappings: { outbound: [rule] }, limits: { maxMappingDepth: 1 } },
    {
      mappings: { outbound: [rule, { ...rule, target: "/other" }] },
      limits: { maxMappingCount: 1 },
    },
    { mappings: { outbound: [rule, { ...rule, target: "/box" }] } },
    { mappings: { outbound: [{ ...rule, target: "/__proto__/invalid" }] } },
    { mappings: { outbound: [{ ...rule, source: "/unsupported" }] } },
  ])
    assert.deepEqual(preview("outbound", draft, { text: "example" }), {
      ok: false,
      code: "INVALID_DRAFT",
    });
});

test("UTF-8 limits apply before parsing and after output escaping at the exact boundary", () => {
  const limit = { ok: false, code: "LIMIT_EXCEEDED" };
  const draft = '{"mappings":{}}';
  const padded = draft.padEnd(PREVIEW_MAX_BYTES);
  assert.deepEqual(previewCustomHttpMapping("inbound", padded, "{}"), {
    ok: true,
    value: {},
  });
  assert.deepEqual(
    previewCustomHttpMapping("inbound", padded + " ", "{}"),
    limit,
  );
  assert.deepEqual(
    previewCustomHttpMapping("inbound", draft, "⛄".repeat(22_000)),
    limit,
  );
  const outbound = { mappings: {}, outbound: { body: "{{/text}}{{/text}}" } };
  const text = "a".repeat(PREVIEW_MAX_BYTES / 2 - 1);
  assert.deepEqual(preview("outbound", outbound, { text }), {
    ok: true,
    value: text + text,
  });
  assert.deepEqual(preview("outbound", outbound, { text: text + "a" }), limit);
  assert.deepEqual(
    preview("outbound", outbound, { text: '"'.repeat(17_000) }),
    limit,
  );
});

test("expanding templates, repeated mapping selections and deep JSON fail closed", () => {
  const limit = { ok: false, code: "LIMIT_EXCEEDED" };
  const text = "x".repeat(40_000);
  assert.deepEqual(
    preview(
      "outbound",
      { mappings: {}, outbound: { body: "{{/text}}".repeat(5_000) } },
      { text },
    ),
    limit,
  );
  const mappings = {
    inbound: ["/text", "/messageId"].map((target) => ({
      source: "/text",
      target,
    })),
  };
  assert.deepEqual(preview("inbound", { mappings }, { text }), limit);
  const deep = "[".repeat(10_000) + "0" + "]".repeat(10_000);
  assert.deepEqual(
    previewCustomHttpMapping("inbound", '{"mappings":{}}', deep),
    limit,
  );
  assert.deepEqual(previewCustomHttpMapping("inbound", deep, "{}"), limit);
});
