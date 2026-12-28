import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { captureViewport } from "../scripts/release/viewport-capture.mjs";

test("release capture check scrolls and verifies the subject before screenshot", async () => {
  const steps = [];
  const page = {
    viewportSize: () => ({ width: 1440, height: 1000 }),
    screenshot: async () => {
      steps.push("screenshot");
      return Buffer.from("frame");
    },
  };
  const locator = (name) => ({
    _apiName: "Locator",
    page: () => page,
    isVisible: async () => {
      steps.push(`visible:${name}`);
      return true;
    },
    boundingBox: async () => {
      steps.push(`viewport:${name}`);
      return { x: 0, y: 0, width: 100, height: 100 };
    },
    evaluate: async () => {
      steps.push(`evaluate:${name}`);
      return { x: 0, y: 0, width: 100, height: 100 };
    },
    scrollIntoViewIfNeeded: async () => steps.push(`scroll:${name}`),
  });
  const subject = locator("subject");
  const detail = locator("detail");
  const frame = await captureViewport(page, subject, [detail]);
  assert.equal(frame.toString(), "frame");
  assert.deepEqual(steps, [
    "visible:subject",
    "scroll:subject",
    "viewport:subject",
    "evaluate:detail",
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
  assert.doesNotMatch(source, /\bpage\.screenshot\(/u);
  assert.match(source, /captureViewport\(page,heading\)/u);
  assert.match(source, /captureViewport\(page,action\)/u);
  assert.match(source, /names\.push\(\{name:n,sha256:createHash/u);
});

test("staged release capture helper imports without Playwright dependencies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wasalx-viewport-capture-"));
  const staged = join(directory, "viewport-capture.mjs");
  try {
    await copyFile(
      new URL("../scripts/release/viewport-capture.mjs", import.meta.url),
      staged,
    );
    const stagedModule = await import(
      `${pathToFileURL(staged).href}?staged=${Date.now()}`
    );
    assert.equal(typeof stagedModule.captureViewport, "function");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
