import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { PLAYWRIGHT_IMAGE } from "./ci-browser-runtime.mjs";

const runDocker = promisify(execFile);
const launchTimeout = 30_000;
const browserServer = `
  const { chromium } = require('@playwright/test');
  chromium.launchServer({ host: '127.0.0.1', headless: true, timeout: ${launchTimeout} }).then(server => {
    console.log(server.wsEndpoint());
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
`;

export async function launchPinnedZammadChromium() {
  const deadline = performance.now() + launchTimeout;
  const signal = AbortSignal.timeout(launchTimeout);
  const { stdout } = await runDocker(
    "docker",
    [
      "create",
      "--pull=never",
      "--init",
      "--network=host",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=512",
      "--shm-size=1g",
      "--user",
      `${process.getuid()}:${process.getgid()}`,
      "--env",
      "HOME=/tmp",
      "--env",
      "PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
      "--workdir",
      "/work",
      "--mount",
      `type=bind,src=${resolve("node_modules")},dst=/work/node_modules,readonly`,
      "--entrypoint",
      "node",
      PLAYWRIGHT_IMAGE,
      "-e",
      browserServer,
    ],
    { signal },
  );
  const id = stdout.trim();
  assert.match(
    id,
    /^[a-f0-9]{64}$/u,
    "Docker did not return a browser container ID",
  );

  let browser;
  let closing;
  const close = () =>
    (closing ??= (async () => {
      try {
        await browser?.close();
      } finally {
        await runDocker("docker", ["rm", "--force", id], {
          timeout: launchTimeout,
        });
      }
    })());

  try {
    // The browser shares the runner's loopback so it can reach the published Zammad fixture port.
    const child = spawn("docker", ["start", "--attach", id], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout });
    let endpoint;
    try {
      [endpoint] = await Promise.race([
        once(lines, "line", { signal }),
        once(child, "close", { signal }).then(([status]) => {
          throw new Error(
            `Pinned Chromium container exited before listening (status ${status})`,
          );
        }),
      ]);
    } finally {
      lines.close();
    }
    assert.match(
      endpoint,
      /^ws:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/[A-Za-z0-9_-]+$/u,
      "Pinned Chromium must listen on loopback",
    );
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
    browser = await chromium.connect(endpoint, { timeout: remaining });
    return { browser, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Pinned Chromium launch and cleanup failed",
      );
    }
    throw error;
  }
}

async function prepare() {
  const pull = spawn(
    "docker",
    ["pull", "--platform=linux/amd64", PLAYWRIGHT_IMAGE],
    { stdio: "inherit" },
  );
  const [status] = await once(pull, "close");
  assert.equal(status, 0, "Pinned Playwright image pull failed");

  const fixture = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("chromium ready");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  let runtime;
  try {
    runtime = await launchPinnedZammadChromium();
    const page = await runtime.browser.newPage();
    await page.goto(`http://127.0.0.1:${fixture.address().port}/`, {
      timeout: launchTimeout,
    });
    assert.equal(
      await page.locator("body").textContent({ timeout: launchTimeout }),
      "chromium ready",
    );
    console.log("Pinned Chromium loaded the synthetic loopback fixture");
  } finally {
    fixture.close();
    await runtime?.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  assert.deepEqual(process.argv.slice(2), ["--prepare"]);
  await prepare();
}
