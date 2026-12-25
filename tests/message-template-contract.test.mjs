import assert from "node:assert/strict";
import test from "node:test";
import {
  messageTemplateBlanks,
  messageTemplateComponents,
  messageTemplateLanguages,
  messageTemplateProblems,
  parseMessageTemplateDraft,
  sameMessageTemplate,
} from "../packages/core/dist/message-template-contract.js";
import { parseMetaTemplateInventoryItem } from "../packages/core/dist/meta-template-inventory.js";
import { approvedTicketTemplate } from "../packages/core/dist/meta-template-continuity.js";

const draft = (content = {}, changes = {}) => ({
  name: "order_ready",
  language: "en",
  category: "UTILITY",
  content: {
    header: null,
    body: "Order {{1}} is ready.",
    examples: ["42"],
    footer: null,
    buttons: [],
    ...content,
  },
  ...changes,
});
const codes = (value) =>
  Object.fromEntries(
    Object.entries(messageTemplateProblems(value)).map(([field, problem]) => [
      field,
      problem.code,
    ]),
  );

test("a written template is trimmed, its buttons stand together, and WasalX can send what Meta approves", () => {
  const parsed = parseMessageTemplateDraft(
    draft({
      header: " Your order ",
      body: "Hello {{1}},\r\nyour order {{2}} is ready. ",
      examples: [" Sara ", "42"],
      footer: "  ",
      buttons: [
        { type: "URL", text: "Track", url: "https://example.com/track" },
        { type: "QUICK_REPLY", text: "Thanks" },
        { type: "PHONE_NUMBER", text: "Call", phone: "+966 50 000 0000" },
      ],
    }),
  );
  assert.deepEqual(codes(parsed), {});
  assert.equal(parsed.content.footer, null);
  const components = messageTemplateComponents(parsed.content);
  assert.deepEqual(components, [
    { type: "HEADER", format: "TEXT", text: "Your order" },
    {
      type: "BODY",
      text: "Hello {{1}},\nyour order {{2}} is ready.",
      example: { body_text: [["Sara", "42"]] },
    },
    {
      type: "BUTTONS",
      buttons: [
        { type: "QUICK_REPLY", text: "Thanks" },
        { type: "URL", text: "Track", url: "https://example.com/track" },
        { type: "PHONE_NUMBER", text: "Call", phone_number: "+966500000000" },
      ],
    },
  ]);
  const held = parseMetaTemplateInventoryItem({
    id: "1",
    name: "order_ready",
    language: "en",
    status: "APPROVED",
    category: "UTILITY",
    parameter_format: "POSITIONAL",
    components,
  });
  assert.equal(approvedTicketTemplate(held)?.parameterCount, 2);
  assert.equal(sameMessageTemplate(components, parsed.content), true);
  assert.equal(sameMessageTemplate(components.slice(1), parsed.content), false);
});

test("Meta's rules are explained before anything is sent", () => {
  assert.deepEqual(
    codes(draft({ body: "", examples: [] }, { name: "", language: "xx" })),
    { name: "REQUIRED", language: "REQUIRED", body: "REQUIRED" },
  );
  assert.deepEqual(codes(draft({}, { name: "Order Ready" })), {
    name: "INVALID",
  });
  assert.deepEqual(codes(draft({ body: "Hi {{1}}" })), {
    body: "BLANK_AT_EDGE",
  });
  for (const body of [
    "Hi {{2}} there",
    "Hi {{1} there",
    "Hi {{name}} there",
    "Hi {{1}} and {{3}} there",
  ])
    assert.deepEqual(codes(draft({ body })), { body: "BLANK_ORDER" }, body);
  assert.deepEqual(codes(draft({ examples: [""] })), {
    "examples.0": "REQUIRED",
  });
  assert.deepEqual(codes(draft({ body: `${"ب".repeat(1024)}` })), {});
  assert.deepEqual(codes(draft({ body: `${"ب".repeat(1025)}` })), {
    body: "TOO_LONG",
  });
  assert.deepEqual(codes(draft({ header: "a\nb", footer: "For {{1}} only" })), {
    header: "ONE_LINE",
    footer: "NO_BLANKS",
  });
  const url = { type: "URL", text: "Open", url: "https://example.com" };
  assert.deepEqual(codes(draft({ buttons: [url, url, url] })), {
    buttons: "TOO_MANY",
  });
  assert.deepEqual(
    codes(
      draft({
        buttons: [
          { ...url, text: "x".repeat(26), url: "javascript:alert(1)" },
          { type: "PHONE_NUMBER", text: "Call", phone: "0500000000" },
        ],
      }),
    ),
    {
      "buttons.0.text": "TOO_LONG",
      "buttons.0.url": "INVALID",
      "buttons.1.phone": "INVALID",
    },
  );
  assert.equal(messageTemplateBlanks("{{1}} and {{1}} again"), 1);
});

test("a malformed request is not read as a template", () => {
  for (const value of [
    null,
    [],
    {},
    { ...draft(), extra: 1 },
    draft({}, { category: "AUTHENTICATION" }),
    draft({ examples: [1] }),
    draft({ buttons: [{ type: "FLOW", text: "x" }] }),
    draft({ buttons: [{ type: "QUICK_REPLY", text: "x", url: "y" }] }),
  ])
    assert.equal(parseMessageTemplateDraft(value), null);
  assert.equal(
    new Set(messageTemplateLanguages).size,
    messageTemplateLanguages.length,
  );
  assert.ok(
    messageTemplateLanguages.every((code) =>
      /^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(code),
    ),
    "The sender accepts every offered language",
  );
});
