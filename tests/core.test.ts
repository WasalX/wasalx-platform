import assert from "node:assert/strict";
import test from "node:test";
import { backoffMs } from "../packages/core/src/delivery.ts";
import { isWithinBusinessHours, type BusinessCalendar } from "../packages/core/src/business-hours.ts";
import { verifyHmac } from "../packages/core/src/security.ts";
import { isOwnedSecretReference } from "../packages/core/src/secret-reference.ts";
import { readFile } from "node:fs/promises";
import { boundedTextProblem, hasControlCharacters, metaAccessTokenProblem, officialGroupTextProblem } from "../packages/core/src/operator-field-rules.ts";

test("business hours use the local date, split shifts and holidays", () => {
  const calendar: BusinessCalendar = {
    timeZone: "America/New_York",
    workingHours: { sat: [["23:30", "24:00"]], sun: [["01:00", "01:30"], ["03:00", "04:00"]] },
    holidays: new Set(["2026-03-14"]),
  };
  for (const [instant, open] of [
    ["2026-03-08T04:29:59Z", false],
    ["2026-03-08T04:30:00Z", true],
    ["2026-03-08T04:59:59Z", true],
    ["2026-03-08T05:00:00Z", false],
    ["2026-03-08T06:01:00Z", true],
    ["2026-03-08T06:30:00Z", false],
    ["2026-03-08T07:01:00Z", true],
    ["2026-03-15T03:31:00Z", false],
  ] as const) assert.equal(isWithinBusinessHours(calendar, new Date(instant)), open, instant);
});

test("delivery backoff grows exponentially and is capped",()=>{assert.equal(backoffMs(1,()=>.5),1000);assert.equal(backoffMs(4,()=>.5),8000);assert.equal(backoffMs(20,()=>.5),900000)});
test("HMAC verification accepts an exact raw-body signature",async()=>{const body='{"event":"message"}';const secret="test-secret";const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const signed=await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(body));const provided=Array.from(new Uint8Array(signed)).map((b)=>b.toString(16).padStart(2,"0")).join("");assert.deepEqual(await verifyHmac({rawBody:body,secret,provided}),{valid:true})});
test("HMAC verification rejects stale requests",async()=>{assert.deepEqual(await verifyHmac({rawBody:"{}",secret:"s",provided:"",timestamp:"1",now:999_000}),{valid:false,reason:"stale"})});
test("secret references are bound to their exact owner namespace",()=>{
  const tenantId="10000000-0000-4000-8000-000000000001";const connectionId="20000000-0000-4000-8000-000000000002";
  const otherConnection="30000000-0000-4000-8000-000000000003";const rotation="a".repeat(64);
  const cases:[string,Parameters<typeof isOwnedSecretReference>[1],boolean][]=[
    [`secret://${tenantId}/connections/${connectionId}/meta`,{kind:"meta-connection",tenantId,connectionId},true],
    [`secret://${tenantId}/connections/${connectionId}/meta/rotations/${rotation}`,{kind:"meta-connection",tenantId,connectionId},true],
    [`secret://${tenantId}/connections/${connectionId}/meta/rotations/not-a-digest`,{kind:"meta-connection",tenantId,connectionId},false],
    [`secret://${tenantId}/connections/${otherConnection}/meta`,{kind:"meta-connection",tenantId,connectionId},false],
    [`secret://${tenantId}/connections/${connectionId}/webhook`,{kind:"waha-webhook",tenantId,connectionId},true],
    [`secret://tenants/${tenantId}/zammad/service`,{kind:"zammad",tenantId,purpose:"service"},true],
    [`secret://tenants/${tenantId}/routing/integrations/crm`,{kind:"routing",tenantId},true],
    [`secret://tenants/30000000-0000-4000-8000-000000000003/routing/integrations/crm`,{kind:"routing",tenantId},false],
    [`secret://tenants/${tenantId}/routing/x/../../../30000000-0000-4000-8000-000000000003/zammad/service`,{kind:"routing",tenantId},false],
    [`secret://tenants/${tenantId}/routing/a//b`,{kind:"routing",tenantId},false],
    [`secret://tenants/${tenantId}/routing/a/`,{kind:"routing",tenantId},false],
    [`secret://tenants/${tenantId}/bot-actions/orders.lookup`,{kind:"bot-action",tenantId,actionKey:"orders.lookup",actionKind:"HTTP_JSON"},true],
    [`secret://tenants/${tenantId}/bot-actions/orders.lookup/credentials/${rotation}`,{kind:"bot-action",tenantId,actionKey:"orders.lookup",actionKind:"HTTP_JSON"},true],
    [`secret://tenants/${tenantId}/bot-actions/other.lookup`,{kind:"bot-action",tenantId,actionKey:"orders.lookup",actionKind:"HTTP_JSON"},false],
    [`secret://tenants/${tenantId}/routing/integrations/40000000-0000-4000-8000-000000000004`,{kind:"bot-action",tenantId,actionKey:"notion.page",actionKind:"NOTION_CREATE_PAGE"},true],
    ["secret://platform/waha/admin",{kind:"exact",expectedReference:"secret://platform/waha/admin"},true],
    ["secret://platform/waha/other",{kind:"exact",expectedReference:"secret://platform/waha/admin"},false],
  ];
  for(const [reference,owner,expected] of cases)assert.equal(isOwnedSecretReference(reference,owner),expected);
});

test("operator field rules match what the control API accepts, so forms name each rejection first", async () => {
  // #1510: forms keep their button enabled and check these rules before they send.
  assert.equal(hasControlCharacters("a\tb"), true);
  assert.equal(hasControlCharacters("a\tb\nc\rd", true), false);
  assert.equal(hasControlCharacters("a\u0007b", true), true);
  assert.equal(hasControlCharacters("a\u007fb"), true);
  assert.equal(hasControlCharacters("مرحبا 😀"), false);
  for (const [value, expected] of [
    ["", "required"], [" Agent:", "required"], ["Agent: ", "required"], [42, "required"],
    ["Agent:", null], ["و".repeat(80), null], ["😀".repeat(80), null], ["a".repeat(81), "long"], ["Agent\u0001", "control"],
  ] as const) assert.equal(boundedTextProblem(value, 80), expected, JSON.stringify(value));
  for (const [value, allowEmpty, expected] of [
    ["", false, "required"], ["   ", false, "required"], ["", true, null], [null, true, "required"],
    ["Support\tteam", false, null], ["Line one\nLine two", true, null], ["Support\u0007", false, "control"],
    ["x".repeat(128), false, null], ["x".repeat(129), false, "long"], [`  ${"x".repeat(128)}  `, false, null],
  ] as const) assert.equal(officialGroupTextProblem(value, 128, allowEmpty), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], [undefined, "required"], ["x".repeat(15), "short"], ["x".repeat(16), null],
    ["x".repeat(4096), null], ["x".repeat(4097), "long"], [`${"x".repeat(16)}\t`, "control"], [`${"x".repeat(16)} `, null],
  ] as const) assert.equal(metaAccessTokenProblem(value), expected, String(value).slice(0, 40));
  // Each server validator calls the shared rule instead of keeping its own copy.
  for (const [path, rule] of [
    ["services/control-api/src/connections.controller.ts", /metaAccessTokenProblem\(value\) !== null/u],
    ["services/control-api/src/meta-groups.client.ts", /officialGroupTextProblem\(value, maximum, allowEmpty\) !== null/u],
    ["services/control-api/src/bot-flows.service.ts", /boundedTextProblem\(value, maximum\) !== null/u],
    ["services/control-api/src/tenant-administration.controller.ts", /invitationEmailValid\(email\)[\s\S]*invitationExpiryValid\(days\)/u],
  ] as const) assert.match(await readFile(new URL(`../${path}`, import.meta.url), "utf8"), rule, path);
});

test("Connect number and the invite display name use the server's own rules", async () => {
  // #1510 review: each form checks exactly the rule of the endpoint it sends to.
  const rules = await import("../packages/core/src/operator-field-rules.ts");
  // Team invite display name (optional): empty after trimming means none; else 1 to 120 UTF-16 units, no controls, tab included.
  for (const [value, expected] of [
    [undefined, null], [null, null], ["", null], ["   ", null], ["\t", null], ["Jane Doe", null], [" Jane ", null],
    ["Jane\tDoe", "control"], ["Jane\u0007Doe", "control"], ["Jane\u007fDoe", "control"],
    ["x".repeat(120), null], ["x".repeat(121), "long"], ["😀".repeat(60), null], ["😀".repeat(61), "long"],
  ] as const) assert.equal(rules.invitationDisplayNameProblem(value), expected, JSON.stringify(value));
  // All providers use the same trimmed UTF-16 limit and reject Unicode Cc.
  for (const [value, expected] of [
    ["", "required"], ["   ", "required"], [undefined, "required"], [null, "required"], [42, "required"],
    ["Support line", null], [" د ", null], ["x".repeat(100), null], [" " + "x".repeat(100) + " ", null],
    ["x".repeat(101), "long"], ["x".repeat(160), "long"], ["x".repeat(161), "long"],
    ["😀".repeat(50), null], ["😀".repeat(51), "long"], ["د".repeat(100), null], ["د".repeat(101), "long"],
    ["Support\tline", "control"], ["Support\u0085line", "control"], ["خط\u0007الدعم", "control"],
    ["\tSupport", "control"], ["خط\n", "control"], ["x\u007f", "control"],
  ] as const) assert.equal(rules.connectionNameProblem(value), expected, JSON.stringify(value));
  // Meta phone-number and WhatsApp Business Account IDs: 5 to 32 ASCII digits.
  for (const [value, expected] of [
    ["", "required"], [undefined, "required"], [12345, "required"], ["1234", "format"], ["12345", null],
    ["1".repeat(32), null], ["1".repeat(33), "format"], ["12a45", "format"], ["١٢٣٤٥", "format"], [" 12345", "format"],
  ] as const) assert.equal(rules.metaNumericIdProblem(value), expected, JSON.stringify(value));
  assert.equal(rules.CONNECTION_NAME_MAX_LENGTH, 100);
  assert.equal(rules.INVITATION_DISPLAY_NAME_MAX_LENGTH, 120);
  assert.deepEqual(rules.META_NUMERIC_ID_DIGITS, { min: 5, max: 32 });
  // The server validators and the forms call these rules instead of keeping their own copies.
  for (const [path, rule] of [
    ["services/control-api/src/connections.controller.ts", /connectionNameProblem\(body\.name\) !== null/u],
    ["services/control-api/src/connections.controller.ts", /metaNumericIdProblem\(value\) !== null/u],
    ["services/control-api/src/meta-signup.service.ts", /connectionNameProblem\(body\.name\) !== null/u],
    ["services/control-api/src/tenant-administration.controller.ts", /invitationDisplayNameProblem\(value\) !== null[\s\S]*?INVITATION_DISPLAY_NAME_INVALID/u],
    ["app/ConnectNumber.tsx", /connectionNameProblem\(sentName\)/u],
    ["app/api/connections/route.ts", /connectionNameProblem\(body\.name\)/u],
    ["app/api/connections/meta/signup/[...path]/route.ts", /connectionNameProblem\(input\.name\)/u],
    // Embedded signup's Start checks the same rule on the trimmed name it sends, so it never refuses silently.
    ["app/MetaSignup.tsx", /connectionNameProblem\(name\.trim\(\)\) !== null/u],
    // Token replacement's submit guard checks the same token rule on the token it sends.
    ["app/ConnectionDetail.tsx", /metaAccessTokenProblem\(token\) !== null/u],
    ["app/ConnectNumber.tsx", /metaNumericIdProblem\(value\)/u],
    ["app/people/InviteDialog.tsx", /invitationDisplayNameProblem\(displayName\)/u],
  ] as const) assert.match(await readFile(new URL(`../${path}`, import.meta.url), "utf8"), rule, path);
});

test("Deliveries reprocess, Meta routing reference, and Meta transition fields share server field rules and busy helpers (#1516, #1529)", async () => {
  const rules = await import("../packages/core/src/operator-field-rules.ts");
  for (const [value, expected] of [
    ["", "required"], ["   ", "required"], [null, "required"],
    ["CASE-401", null], [" " + "x".repeat(256) + " ", null],
    ["x".repeat(257), "long"], ["CASE\u0007-1", "control"], ["CASE\t1", "control"],
  ] as const) assert.equal(rules.reviewReferenceProblem(value), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], ["   ", "required"], ["not-a-uuid", "format"],
    ["10000000-0000-4000-8000-000000000001", null],
    ["  10000000-0000-4000-8000-000000000001  ", null],
  ] as const) assert.equal(rules.connectionReferenceProblem(value), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], ["a".repeat(63), "format"], ["A".repeat(64), "format"], ["a".repeat(64), null],
  ] as const) assert.equal(rules.sha256HexProblem(value), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], ["9", null], ["9".repeat(32), null], ["9".repeat(33), "long"], ["9a", "format"],
  ] as const) assert.equal(rules.metaTransitionReceiverIdProblem(value), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], ["2026.10_v1-a", null], ["a".repeat(128), null], ["a".repeat(129), "long"], ["bad version!", "format"],
  ] as const) assert.equal(rules.metaTransitionTermsVersionProblem(value), expected, JSON.stringify(value));
  for (const [value, expected] of [
    ["", "required"], ["Approved terms", null], ["a".repeat(32_768), null], ["a".repeat(32_769), "long"],
    ["ش".repeat(16_384), null], ["ش".repeat(16_385), "long"],
  ] as const) assert.equal(rules.metaTransitionTermsTextProblem(value), expected, JSON.stringify(value));
  for (const [path, rule] of [
    ["app/Deliveries.tsx", /reviewReferenceProblem[\s\S]*focusFirstInvalidField[\s\S]*busyButton/u],
    ["app/CaseLifecycle.tsx", /busyButton/u],
    ["app/MetaCustomerPaymentPolicy.tsx", /busyButton/u],
    ["app/platform/PlatformConsole.tsx", /connectionReferenceProblem[\s\S]*focusFirstInvalidField[\s\S]*busyButton/u],
    ["app/platform/MetaTransitionOperator.tsx", /sha256HexProblem[\s\S]*metaTransitionReceiverIdProblem[\s\S]*metaTransitionTermsVersionProblem[\s\S]*metaTransitionTermsTextProblem[\s\S]*focusFirstInvalidField[\s\S]*busyButton/u],
    ["app/platform/MetaCostManagement.tsx", /busyButton/u],
    ["app/design-system/primitives.tsx", /disabled: false as const[\s\S]*aria-disabled/u],
  ] as const) assert.match(await readFile(new URL(`../${path}`, import.meta.url), "utf8"), rule, path);
});
