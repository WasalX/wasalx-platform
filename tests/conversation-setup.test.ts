import assert from "node:assert/strict";
import test from "node:test";
import {
  checkField,
  checkRating,
  checkReply,
  checkTagName,
  cleanShortcut,
  parseSetupIntent,
  replySegments,
  setupFailure,
  setupWrites,
  teamChoice,
  type SetupArea,
} from "../lib/conversation-setup.ts";

const operation_id = "10000000-0000-4000-8000-000000000001";

test("recovery accepts only the two identifiers of the same screen", () => {
  assert.equal(parseSetupIntent(null, "tags"), null);
  for (const area of Object.keys(setupWrites) as SetupArea[])
    for (const kind of setupWrites[area]) {
      const intent = { operation_id, kind };
      assert.deepEqual(parseSetupIntent(JSON.stringify(intent), area), intent);
      for (const invalid of [
        { ...intent, body: "must-not-persist" },
        { ...intent, operation_id: "bad" },
        { ...intent, kind: "TEAM_SAVE" },
      ])
        assert.throws(() => parseSetupIntent(JSON.stringify(invalid), area));
    }
  assert.throws(() =>
    parseSetupIntent(
      JSON.stringify({ operation_id, kind: "TAG_SAVE" }),
      "replies",
    ),
  );
  for (const raw of ["", "null", "[]", "{", " ".repeat(257)])
    assert.throws(() => parseSetupIntent(raw, "tags"));
});

test("only a clear refusal counts as not saved", () => {
  const cases = [
    [{ status: 403, code: "REAUTHENTICATION_REQUIRED" }, "reauthenticate"],
    [{ status: 503, code: "WORKSPACE_OUTCOME_UNKNOWN" }, "unknown"],
    [{ status: 401 }, "denied"],
    [{ status: 403 }, "denied"],
    [{ status: 409 }, "conflict"],
    [{ status: 400 }, "rejected"],
    [{ status: 404 }, "rejected"],
    [{ status: 408 }, "unknown"],
    [{ status: 500 }, "unknown"],
    [new TypeError("Failed to fetch"), "unknown"],
    [null, "unknown"],
  ] as const;
  for (const [cause, expected] of cases)
    assert.equal(setupFailure(cause), expected);
});

test("form checks match the server limits", () => {
  const reply = {
    name: "A",
    shortcut: "",
    body: "One\nTwo",
    language: null,
    teams: null,
    active: true,
  };
  assert.deepEqual(checkReply(reply), {});
  assert.deepEqual(
    checkReply({ ...reply, body: "x".repeat(4097), teams: [] }),
    {
      body: { problem: "tooLong", limit: 4096 },
      teams: { problem: "required" },
    },
  );
  assert.equal(
    checkReply({ ...reply, body: "a\u0000" }).body?.problem,
    "characters",
  );
  assert.equal(cleanShortcut(" //hello "), "hello");
  assert.equal(teamChoice([]), null);

  assert.equal(checkTagName("vip", [{ name: "VIP" }])?.problem, "duplicate");
  assert.equal(checkTagName("a,b", [])?.problem, "characters");
  assert.equal(checkTagName("New", [{ name: "VIP" }]), undefined);

  const field = {
    name: "City",
    type: "choice" as const,
    choices: ["A"],
    required: false,
    active: true,
  };
  assert.deepEqual(checkField(field, []), {});
  assert.equal(
    checkField({ ...field, choices: [] }, []).choices?.problem,
    "required",
  );
  assert.equal(
    checkField({ ...field, choices: ["A", "A"] }, []).choices?.problem,
    "duplicate",
  );
  assert.deepEqual(checkField({ ...field, type: "date", choices: [] }, []), {});

  const rating = {
    enabled: false,
    question_en: "Q",
    question_ar: " ",
    delay_minutes: 0,
    teams: null,
  };
  assert.deepEqual(checkRating(rating), {
    question_ar: { problem: "required" },
  });
});

test("placeholders are found and other braces stay text", () => {
  assert.deepEqual(replySegments("Hi {customer}, {other}"), [
    { text: "Hi " },
    { placeholder: "customer" },
    { text: ", {other}" },
  ]);
});
