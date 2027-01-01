import assert from "node:assert/strict";
import test from "node:test";
import { supportReferenceFor } from "../app/platform/support-reference.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { createTranslator } from "../lib/i18n/translate.ts";

for (const locale of ["en", "ar"]) {
  test(
    locale + ": support actions distinguish requests for the same workspace",
    () => {
      const t = createTranslator(getMessages(locale));
      const tenant = "Synthetic workspace";
      for (const key of [
        "platform.support.inspectLabel",
        "operator.support.assignLabel",
        "operator.support.cancelLabel",
        "operator.support.endLabel",
      ]) {
        const label = t(key, { tenant, code: "ABC12345" });
        assert.ok(label.includes(tenant), key);
        assert.ok(label.includes("ABC12345"), key);
        assert.notEqual(label, t(key, { tenant, code: "ABC12346" }), key);
      }
    },
  );
}

test("support references expand both colliding suffixes across pages", () => {
  const first = { id: "10000000-0000-4000-8000-0000abcdabcd" };
  const second = { id: "20000000-0000-4000-8000-0000abcdabcd" };
  const third = { id: "10000000-0000-4000-8000-0000abcdabce" };
  assert.equal(supportReferenceFor([first])(first.id), "ABCDABCD");
  for (const items of [
    [first, second, third],
    [third, second, first],
  ]) {
    const referenceFor = supportReferenceFor(items);
    assert.equal(referenceFor(first.id), first.id.toUpperCase());
    assert.equal(referenceFor(second.id), second.id.toUpperCase());
    assert.equal(referenceFor(third.id), "ABCDABCE");
  }
});
