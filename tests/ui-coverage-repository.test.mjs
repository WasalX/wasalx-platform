import assert from "node:assert/strict";
import test from "node:test";
import { repositoryUiCoverage } from "../scripts/ui-coverage.mjs";

test("real application and Storybook tests cover controls in the app inventory", (t) => {
  const { controls, rows } = repositoryUiCoverage();
  const total = [...controls.values()].reduce(
    (count, entries) => count + entries.length,
    0,
  );
  const covered = new Set(
    rows.flatMap(({ coveredControls }) => [...coveredControls]),
  );
  t.diagnostic(
    `UI controls covered across all profiles: ${covered.size}/${total}`,
  );
  for (const { role, viewport, coveredControls } of rows)
    t.diagnostic(`${role}/${viewport}: ${coveredControls.size}/${total}`);

  const owner = rows.find(
    ({ role, viewport }) => role === "tenant_owner" && viewport === "desktop",
  );
  const reply = controls
    .get("/")
    .find(({ attrs }) => attrs.get("id") === "demo-reply");
  assert(
    reply && owner?.coveredControls.has("/ " + reply.source),
    "Public-site E2E covers the demo reply field",
  );

  const story = rows.find(
    ({ role, viewport }) => role === "visual_fixture" && viewport === "desktop",
  );
  const prepare = controls
    .get("/app")
    .find(
      ({ source, name }) =>
        source.startsWith("app/MetaSignup.tsx:") &&
        name.includes("Prepare Meta setup"),
    );
  assert(
    prepare && story?.coveredControls.has("/app " + prepare.source),
    "Storybook covers the Meta signup prepare button",
  );
});
