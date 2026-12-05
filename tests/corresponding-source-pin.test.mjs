import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
} from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePin } from "../scripts/fetch-zammad-addon.mjs";

test("corresponding source requires its exact clean pinned repository", async () => {
  let bash = "/bin/bash";
  if (process.platform === "win32") {
    const programFiles = process.env.ProgramFiles;
    assert.ok(
      programFiles,
      "ProgramFiles is required to locate Git Bash (bash.exe)",
    );
    bash = join(programFiles, "Git", "bin", "bash.exe");
  }
  const root = await mkdtemp(
    join(dirname(fileURLToPath(import.meta.url)), ".source-pin-"),
  );
  const checkout = join(root, ".zammad-addon"),
    scripts = join(root, "scripts");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const command = (exe, args, cwd = checkout) =>
    spawnSync(exe, args, {
      cwd,
      env,
      encoding: "utf8",
      windowsHide: true,
      timeout: 20000,
    });
  try {
    await mkdir(checkout);
    await mkdir(scripts);
    await mkdir(join(checkout, "zammad-package"));
    await writeFile(
      join(checkout, "zammad-package/package-source.json"),
      JSON.stringify({ version: "1.0.0" }),
    );
    assert.equal(
      command("git", ["init", "--quiet", "--initial-branch=main"]).status,
      0,
    );
    assert.equal(command("git", ["add", "."]).status, 0);
    assert.equal(
      command("git", [
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "fixture",
      ]).status,
      0,
    );
    const commit = command("git", ["rev-parse", "HEAD"]).stdout.trim();
    const script = join(scripts, "build-corresponding-source.sh");
    await writeFile(
      script,
      await readFile(
        new URL("../scripts/build-corresponding-source.sh", import.meta.url),
      ),
    );
    await writeFile(
      join(root, "zammad-addon.json"),
      JSON.stringify({ commit: "a".repeat(40) }),
    );
    const denied = command(bash, [script, join(root, "denied")], root);
    assert.ifError(denied.error);
    assert.equal(denied.status, 2);
    assert.match(denied.stderr, /pinned commit/);
    assert(
      !(await readdir(root, { recursive: true })).some((path) =>
        path.endsWith(".tar.gz"),
      ),
    );
    await writeFile(
      join(root, "zammad-addon.json"),
      JSON.stringify({ commit }),
    );
    const accepted = command(bash, [script, join(root, "accepted")], root);
    assert.ifError(accepted.error);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(
      (await readdir(root, { recursive: true })).filter((path) =>
        path.endsWith(".tar.gz"),
      ).length,
      1,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("platform Zammad revision matches the pinned add-on accessibility fixture", async () => {
  const pin = validatePin(
    JSON.parse(
      await readFile(new URL("../zammad-addon.json", import.meta.url), "utf8"),
    ),
  );
  const { revision } = JSON.parse(
    execFileSync("git", ["show", `${pin.commit}:zammad-upstream.json`], {
      cwd: new URL("../.zammad-addon/", import.meta.url),
      encoding: "utf8",
      timeout: 10000,
      windowsHide: true,
    }),
  );
  assert.match(
    revision,
    /^[a-f0-9]{40}$/u,
    `Invalid zammad-upstream.json revision at add-on commit ${pin.commit}`,
  );
  assert.equal(
    pin.upstreamRevision,
    revision,
    `Platform Zammad revision ${pin.upstreamRevision} differs from add-on accessibility fixture revision ${revision}`,
  );
});
