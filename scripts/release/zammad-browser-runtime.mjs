import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import {
  onBrowserCancellation,
  playwrightFixtureImage,
  settleOwnedContainer,
} from "./ci-browser-runtime.mjs";

const launchTimeout = 30_000;
const containerId = /^[a-f0-9]{64}$/u;
const completeIdLine = /^[a-f0-9]{64}\r?\n$/u;
const browserServer = `
  const { chromium } = require('@playwright/test');
  chromium.launchServer({ host: '127.0.0.1', headless: true, timeout: ${launchTimeout} }).then(server => {
    console.log(server.wsEndpoint());
  }).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
`;

// Playwright loads only when the default connect runs, after the container
// prints its endpoint. A failed load settles the container like any failed
// connect.
const connectPlaywright = async (endpoint) => {
  const { chromium } = await import("@playwright/test");
  return chromium.connect(endpoint.url, { timeout: endpoint.timeout });
};

export async function launchPinnedZammadChromium(connect = connectPlaywright) {
  const { mirror: image } = playwrightFixtureImage();
  assert.equal(
    process.env.WASALX_CI_PLAYWRIGHT_IMAGE,
    image,
    "Preload the Playwright fixture mirror before launching Chromium",
  );
  const deadline = performance.now() + launchTimeout;
  const name = `wasalx-zammad-chromium-${randomUUID()}`;
  const createArgs = [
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
  ];

  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now()))),
  ]);
  let child;
  let browser;
  let id;
  let creating = true;
  let createOutput = "";
  let createCancellation;
  let cancellationDeadline = Infinity;
  let cleanupError;
  let settled = false;
  const cleanupBudget = () =>
    Math.min(
      6_000,
      Math.max(1, Math.ceil(cancellationDeadline - performance.now())),
    );
  const stopCli = () => {
    if (child?.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
  };
  const settle = () => {
    if (!id || settled || cleanupError) return;
    stopCli();
    try {
      settleOwnedContainer(id, name, cleanupBudget(), image, false);
      settled = true;
    } catch (error) {
      cleanupError = error;
      process.stderr.write(
        `Zammad Chromium cleanup is unverified: ${error.message}\n`,
      );
    }
  };
  const disposeSignals = onBrowserCancellation((received, budget) => {
    cancellationDeadline = Math.min(
      cancellationDeadline,
      performance.now() + budget,
    );
    controller.abort(
      new DOMException(
        `Zammad Chromium interrupted by ${received}`,
        "AbortError",
      ),
    );
    if (creating && !completeIdLine.test(createOutput)) {
      // Keep reading Docker's ID until the signal grace window is nearly exhausted.
      clearTimeout(createCancellation);
      createCancellation = setTimeout(
        stopCli,
        Math.max(1, cleanupBudget() - 100),
      );
    } else if (creating) stopCli();
    else settle();
  });
  const close = async () => {
    settle();
    disposeSignals();
    await browser?.close();
    if (cleanupError) throw cleanupError;
  };

  try {
    child = spawn("docker", createArgs, {
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      createOutput += chunk;
      if (
        createOutput.length > 256 ||
        (controller.signal.aborted && completeIdLine.test(createOutput))
      )
        stopCli();
    });
    let status;
    try {
      [status] = await once(child, "close");
    } finally {
      clearTimeout(createCancellation);
      creating = false;
      const output = createOutput.trim();
      if (containerId.test(output)) id = output;
      else
        process.stderr.write(
          "No full container ID was captured; settlement is unverified. No Zammad Chromium container was started.\n",
        );
    }
    signal.throwIfAborted();
    assert.equal(
      status,
      0,
      "Docker could not create the pinned Chromium container",
    );
    assert(id, "Docker did not return a browser container ID");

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
