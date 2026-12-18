import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { checkBrowserApplicability } from "../scripts/check-browser-applicability.mjs";

const plan = JSON.parse(readFileSync(".github/ci-evidence/plan.json", "utf8"));
const registration =
  '(role === "tenant_owner" ? test : test.skip)("owner", async () => {';
const project = '  test.skip(testInfo.project.name !== "desktop");';
const rules = [
  { roles: ["tenant_owner"], sites: ["example.spec.ts:1"] },
  { projects: ["desktop"], sites: ["example.spec.ts:2"] },
];
const check = (lines) =>
  checkBrowserApplicability(rules, () => lines.join("\n"));

test("the checked-in browser plan matches the Playwright sources", () => {
  assert.deepEqual(checkBrowserApplicability(plan.browserApplicability), []);
});

test("a leading import reports both moves even when a skip occupies the old project line", () => {
  const errors = check(['import "./journey";', registration, project, "});"]);
  assert.match(errors.join("\n"), /tests\/e2e\/example.spec.ts:1 .*actual.*2/);
  assert.match(errors.join("\n"), /tests\/e2e\/example.spec.ts:2 .*actual.*3/);
});

test("missing and substituted conditions cannot keep a stale approval", () => {
  for (const replacement of [
    "",
    "// " + project,
    JSON.stringify(project) + ";",
    'test.skip(role !== "tenant_owner");',
    'test.skip(testInfo.project.name !== "mobile-390");',
    'other.skip(testInfo.project.name !== "desktop");',
  ]) {
    assert.match(
      check([registration, replacement, "});"]).join("\n"),
      /example.spec.ts:2 /,
      replacement,
    );
  }
});

test("extra journey registrations after approved sites leave coverage intact", () => {
  assert.deepEqual(
    check([registration, project, "});", 'registerJourney("en");']),
    [],
  );
});

test("leading imports flag every affected English and Arabic site and no other file", () => {
  const affected = new Set([
    "tests/e2e/application.spec.ts",
    "tests/e2e/arabic.spec.ts",
  ]);
  const errors = checkBrowserApplicability(
    plan.browserApplicability,
    (file) => {
      const source = readFileSync(file, "utf8");
      return affected.has(file) ? 'import "./journey";\n' + source : source;
    },
  );
  const expected = plan.browserApplicability
    .flatMap((rule) => rule.sites)
    .map((site) => "tests/e2e/" + site)
    .filter((site) => affected.has(site.split(":")[0]));
  assert.ok(expected.length);
  assert.deepEqual(
    errors
      .filter((error) => error.includes(" expected "))
      .map((error) => error.split(" ")[0])
      .sort(),
    expected.sort(),
  );
  assert.ok(errors.every((error) => affected.has(error.split(":")[0])));
});

test("unreadable, malformed or ambiguous sites fail closed", () => {
  assert.throws(
    () =>
      checkBrowserApplicability(rules, () => {
        throw new Error("missing source");
      }),
    /missing source/,
  );
  assert.throws(() => check([registration, project]), /example.spec.ts:/);
  assert.match(
    check([registration, project + project, "});"]).join("\n"),
    /ambiguous/,
  );
});
