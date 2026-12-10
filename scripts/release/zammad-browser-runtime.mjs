import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { chromium } from "@playwright/test";
import {
  onBrowserCancellation,
  playwrightFixtureImage,
  settleOwnedContainer,
} from "./ci-browser-runtime.mjs";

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

export async function launchPinnedZammadChromium(
  connect = (endpoint) =>
    chromium.connect(endpoint.url, { timeout: endpoint.timeout }),
) {
  const { mirror: image } = playwrightFixtureImage();
  assert.equal(
    process.env.WASALX_CI_PLAYWRIGHT_IMAGE,
    image,
    "Preload the Playwright fixture mirror before launching Chromium",
  );
  const deadline = performance.now() + launchTimeout;
  const name = `wasalx-zammad-chromium-${randomUUID()}`;
  const created = spawnSync(
    "docker",
    [
      "create",
      "--name",
      name,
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
      image,
      "-e",
      browserServer,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  if (created.error) throw created.error;
  assert.equal(
    created.status,
    0,
    "Docker could not create the pinned Chromium container",
  );
  const id = created.stdout.trim();
  assert.match(
    id,
    /^[a-f0-9]{64}$/u,
    "Docker did not return a browser container ID",
  );

  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
  ]);
  let child;
  let browser;
  let cleanupError;
  let settled = false;
  const settle = (budget) => {
    if (settled) return;
    settled = true;
    try {
      settleOwnedContainer(id, name, budget, image, false);
    } catch (error) {
      cleanupError = error;
      process.stderr.write(
        `Zammad Chromium cleanup is unverified: ${error.message}\n`,
      );
    } finally {
      if (child?.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
    }
  };
  const disposeSignals = onBrowserCancellation((received, budget) => {
    controller.abort(new Error(`Zammad Chromium interrupted by ${received}`));
    settle(budget);
  });
  const close = async () => {
    settle(6_000);
    disposeSignals();
    await browser?.close();
    if (cleanupError) throw cleanupError;
  };

  try {
    // The browser shares loopback with the runner to reach the published synthetic Zammad port.
    child = spawn("docker", ["start", "--attach", id], {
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
    browser = await connect({
      url: endpoint,
      timeout: Math.max(1, Math.ceil(deadline - performance.now())),
    });
    signal.throwIfAborted();
    return { browser, close };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        "Pinned Chromium launch and cleanup failed",
      );
    }
    throw error;
  }
}
