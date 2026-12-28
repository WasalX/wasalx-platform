import assert from "node:assert/strict";
import test from "node:test";
import { captureViewport } from "../scripts/release/viewport-capture.mjs";

test("release capture check scrolls and verifies the subject before screenshot", async () => {
  const steps = [];
  const page = {
    screenshot: async () => {
      steps.push("screenshot");
      return Buffer.from("frame");
    },
  };
  const locator = (name) => ({
    _apiName: "Locator",
    page: () => page,
    scrollIntoViewIfNeeded: async () => steps.push(`scroll:${name}`),
    _expect: async (expression) => {
      steps.push([name, expression]);
      return { matches: true };
    },
  });
  const subject = locator("subject");
  const detail = locator("detail");
  const frame = await captureViewport(page, subject, [detail]);
  assert.equal(frame.toString(), "frame");
  assert.deepEqual(steps, [
    ["subject", "to.be.visible"],
    "scroll:subject",
    ["subject", "to.be.in.viewport"],
    ["detail", "to.be.in.viewport"],
    "screenshot",
  ]);
  await assert.rejects(
    () => captureViewport(page, { ...subject, page: () => ({}) }),
    /captured page/u,
  );
});

test("access UI routes viewport screenshots through the bound capture helper", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(
    new URL("../scripts/release/access-ui.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /import \{captureViewport\} from ['"]\.\/viewport-capture\.mjs['"]/u,
  );
  assert.doesNotMatch(source, /record\([^\n]*page\.screenshot\(\)/u);
  assert.match(source, /captureViewport\(page,heading\)/u);
  assert.match(source, /captureViewport\(page,action\)/u);
  assert.match(source, /names\.push\(\{name:n,sha256:createHash/u);
});
