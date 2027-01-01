import assert from "node:assert/strict";
import test from "node:test";
import {
  createSmsOptOutClassifier,
  measureSms,
  normalizeSmsE164,
  smsOptOutDecision,
} from "../packages/core/dist/sms.js";
import { smsPresetIdentities } from "../services/connector-worker/dist/packages/connectors/src/sms-presets.js";
import { nativeSmsCapabilities } from "../services/connector-worker/dist/packages/connectors/src/sms/dispatch.js";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/presets.js";

test("native SMS identities follow the existing SMS presets without transport settings", () => {
  assert.deepEqual(smsPresetIdentities, {
    twilioSms: customHttpPresets.twilioSms.identity,
    vonageSms: customHttpPresets.vonageSms.identity,
    unifonicSms: customHttpPresets.unifonicSms.identity,
  });
  assert.equal(
    new Set(Object.values(smsPresetIdentities).map(({ id }) => id)).size,
    3,
  );
});

for (const name of ["twilioSms", "vonageSms", "unifonicSms"]) {
  test(`${name} advertises only outbound text on the unsigned HTTP template`, () => {
    const preset = customHttpPresets[name];
    assert.deepEqual(preset.capabilities, {
      sendText: true,
      receiveText: false,
      receipts: false,
      media: false,
      groups: false,
    });
  });
}

test("native SMS enables only direct text and delivery reports", () => {
  const capabilities = nativeSmsCapabilities();
  const enabled = Object.keys(capabilities).filter(
    (key) => capabilities[key] === true,
  );
  assert.deepEqual(enabled.sort(), ["deliveryReceipts", "direct", "text"]);
  assert.equal(capabilities.choices, "NONE");
  assert.deepEqual(capabilities.authModes, ["API_KEY"]);
});

test("SMS addresses normalize only explicit international numbers", () => {
  for (const input of [
    "+12025550123",
    " +1 (202) 555-0123 ",
    "+1-202-555-0123",
    "+1(202)5550123",
  ]) {
    assert.equal(normalizeSmsE164(input), "+12025550123");
  }
  for (const length of [6, 15]) {
    const value = "+" + "1".repeat(length);
    assert.equal(normalizeSmsE164(value), value);
  }
});

test("SMS addresses reject ambiguous prefixes, hidden characters, invalid groups and extensions", () => {
  for (const value of [
    null,
    true,
    12025550123,
    ["+12025550123"],
    "",
    "+12345",
    "+1234567890123456",
    "2025550123",
    "0012025550123",
    "+0123456",
    "+١٢٠٢٥٥٥٠١٢٣",
    "++12025550123",
    "+1 (0) 202 555 0123",
    "+1 (202 555-0123",
    "+12025550123-",
    "+1202--5550123",
    "+12025550123 ext 2",
    "tel:+12025550123",
    "+12025550123\n",
    "+1202\u200b5550123",
    "+1202\t5550123",
    "+12025550123\0",
  ])
    assert.equal(normalizeSmsE164(value), undefined, JSON.stringify(value));
});

test("GSM-7 counts basic characters once and every extension as two septets", () => {
  for (const character of "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ¤¡ÄÖÑÜ§¿äöñüà") {
    assert.deepEqual(measureSms(character), {
      encoding: "GSM-7",
      units: 1,
      segments: 1,
      remaining: 159,
    });
  }
  for (const character of "^{}\\[~]|€\f") {
    assert.deepEqual(measureSms(character), {
      encoding: "GSM-7",
      units: 2,
      segments: 1,
      remaining: 158,
    });
  }
  for (const character of ["\x1b", "\t", "“", "ç", "á", "\u0060"]) {
    assert.equal(measureSms(character).encoding, "UCS-2");
  }
});

test("a single GSM-7 segment uses 160 units and concatenated segments use 153", () => {
  for (const [units, segments, remaining] of [
    [0, 0, 160],
    [159, 1, 1],
    [160, 1, 0],
    [161, 2, 145],
    [306, 2, 0],
    [307, 3, 152],
  ]) {
    assert.deepEqual(measureSms("a".repeat(units)), {
      encoding: "GSM-7",
      units,
      segments,
      remaining,
    });
  }
  assert.deepEqual(measureSms("^".repeat(80)), measureSms("a".repeat(160)));
  assert.deepEqual(measureSms("^".repeat(81)), {
    encoding: "GSM-7",
    units: 162,
    segments: 2,
    remaining: 143,
  });
});

test("one Unicode character switches the entire message to UTF-16, including GSM escapes", () => {
  assert.deepEqual(measureSms("^".repeat(69) + "ب"), {
    encoding: "UCS-2",
    units: 70,
    segments: 1,
    remaining: 0,
  });
  assert.deepEqual(measureSms("مَرْحَبًا"), {
    encoding: "UCS-2",
    units: 9,
    segments: 1,
    remaining: 61,
  });
  assert.deepEqual(measureSms("🙂".repeat(35)), measureSms("م".repeat(70)));
  for (const text of ["\ud800", "م\udc00", "🙂\ud800a"]) {
    assert.throws(() => measureSms(text), /Invalid UTF-16/);
  }
});

test("Arabic uses 70 units in one segment and 67 thereafter", () => {
  for (const [units, segments, remaining] of [
    [69, 1, 1],
    [70, 1, 0],
    [71, 2, 63],
    [134, 2, 0],
    [135, 3, 66],
  ]) {
    assert.deepEqual(measureSms("س".repeat(units)), {
      encoding: "UCS-2",
      units,
      segments,
      remaining,
    });
  }
});

test("two-unit characters never straddle a multipart boundary, even with the same total units", () => {
  for (const [encoding, basic, pair, capacity] of [
    ["GSM-7", "a", "€", 153],
    ["UCS-2", "س", "🙂", 67],
  ]) {
    const units = 2 * capacity;
    const fillsPart =
      basic.repeat(capacity - 2) + pair + basic.repeat(capacity);
    const crossesPart =
      basic.repeat(capacity - 1) + pair + basic.repeat(capacity - 1);
    assert.deepEqual(measureSms(fillsPart), {
      encoding,
      units,
      segments: 2,
      remaining: 0,
    });
    assert.deepEqual(measureSms(crossesPart), {
      encoding,
      units,
      segments: 3,
      remaining: capacity - 1,
    });
    assert.deepEqual(measureSms(pair.repeat(capacity)), {
      encoding,
      units,
      segments: 3,
      remaining: capacity - 2,
    });
  }
});

test("whole-message STOP defaults cover English and Arabic across case, spacing and RTL marks", () => {
  const classify = createSmsOptOutClassifier();
  for (const text of [
    "\n sToP  ",
    "STOPALL",
    "stop all",
    "unsubscribe",
    "end",
    "Quit",
    "REVOKE",
    "optout",
    "opt out",
    "cancel",
    "توقف",
    "تَـوَقَّفْ",
    "\u200fإيقاف",
    "ايقاف",
    "إلغاء",
    "الغاء",
    "إلغاء  الاشتراك",
    "الغاء الاشتراك",
  ])
    assert.equal(classify(text), "OPT_OUT", text);
  for (const text of [
    "",
    "  ",
    "START",
    "YES",
    "unstoppable",
    "don't stop",
    "stop please",
    "STOP!",
    "weekend",
    "إلغاء الطلب",
    "لا تتوقف",
  ]) {
    assert.equal(classify(text), "OTHER", text);
  }
});

test("custom opt-outs are literal, additive and isolated to the compiled policy", () => {
  const keywords = [" leave  now ", "انسحاب", "end.*"];
  const classify = createSmsOptOutClassifier(keywords);
  keywords[0] = "mutated";
  for (const text of ["LEAVE NOW", "انسحاب", "END.*", "STOP", "إلغاء"]) {
    assert.equal(classify(text), "OPT_OUT");
  }
  for (const text of ["mutated", "ending", "leave", "طلب انسحاب"]) {
    assert.equal(classify(text), "OTHER");
  }
  assert.equal(createSmsOptOutClassifier()("انسحاب"), "OTHER");
});

test("malformed keyword settings reject the entire policy with a redacted location", () => {
  for (const value of [null, "STOP", Array(65).fill("STOP")]) {
    assert.throws(() => createSmsOptOutClassifier(value), /at most 64/);
  }
  for (const value of [
    42,
    null,
    " ",
    "ـ",
    "\u200e",
    "hidden\0",
    "x".repeat(65),
  ]) {
    assert.throws(() => createSmsOptOutClassifier(["leave", value]), {
      message: "Invalid SMS opt-out keyword at index 1",
    });
  }
});

test("only an explicit negative opt-out lookup passes the outbound gate", () => {
  assert.equal(smsOptOutDecision(true), "BLOCK_OPTED_OUT");
  assert.equal(smsOptOutDecision(false), "ALLOW");
  for (const state of [
    undefined,
    null,
    0,
    1,
    "false",
    "OTHER",
    {},
    [],
    new Error("lookup failed"),
  ]) {
    assert.equal(smsOptOutDecision(state), "BLOCK_UNKNOWN");
  }
});
