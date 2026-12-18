import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { lifecycle, native } from "./ci-browser-runtime-fixture.mjs";

for (const held of ["ps", "inspect"]) {
  test(
    `SIGTERM removes the Zammad browser while Docker ${held} is pending`,
    native,
    async (t) => {
      const source = readFileSync(
        new URL("./zammad-image-browser-compat.test.mjs", import.meta.url),
        "utf8",
      );
      const start = source.indexOf("const containerIds = ");
      const end = source.indexOf("const actualCaps = ", start);
      assert(start >= 0 && end > start);
      const census = source.slice(start, end);
      assert.doesNotMatch(
        census,
        /\b(?:docker|execFileSync|spawnSync)\(/u,
        "synchronous census blocks browser cancellation",
      );
      // Exercise the compatibility job's actual calls, holding the selected command until signal cleanup completes.
      const result = await lifecycle(
        t,
        `zammad-census-${held}`,
        "SIGTERM",
        `
      const directory = "fixture", project = "fixture";
      const hold = async command => {
        if (command !== ${JSON.stringify(held)}) return;
        process.stdout.write("CONNECTED\\n");
        await cancelled;
        assert.equal(JSON.parse(readFileSync(process.env.BROWSER_STATE, "utf8")).own, null);
      };
      const runCompose = async (dir, name, args, timeout) => {
        assert.deepEqual([dir, name, args, timeout], [directory, project, ["ps", "--all", "--quiet"], 120_000]);
        await hold("ps");
        return "fixture-id";
      };
      const runDocker = async (args, timeout) => {
        assert.deepEqual([args, timeout], [["inspect", "fixture-id"], 20_000]);
        await hold("inspect");
        return { stdout: "[]" };
      };
      ${census}
      assert.deepEqual(containers, []);
    `,
      );
      assert.equal(result.code, 143, result.stderr);
      assert.equal(result.state.own, null);
      assert.deepEqual(
        result.actions.map((args) => args[0]),
        ["create", "start", "inspect", "rm", "inspect"],
      );
      assert.deepEqual(result.actions[3], ["rm", "--force", result.id]);
    },
  );
}

for (const [mode, signal] of [
  ["zammad-start-in-flight", "SIGTERM"],
  ["zammad-startup", "SIGINT"],
  ["zammad-connected", "SIGTERM"],
]) {
  test(
    `${signal} settles only the Zammad Chromium container during ${mode.slice(7)}`,
    native,
    async (t) => {
      const result = await lifecycle(t, mode, signal);
      assert.equal(result.code, signal === "SIGINT" ? 130 : 143, result.stderr);
      assert.equal(result.state.own, null);
      assert.deepEqual(result.actions, [
        result.actions[0],
        ["start", "--attach", result.id],
        result.actions[2],
        ["rm", "--force", result.id],
        result.actions[2],
      ]);
      assert.equal(result.actions[2][0], "inspect");
    },
  );
}

test(
  "Zammad settles a full ID received before cancelled Docker create exits",
  native,
  async (t) => {
    const result = await lifecycle(t, "zammad-create-known", "SIGTERM");
    assert.equal(result.code, 143, result.stderr);
    assert.equal(result.state.own, null, result.stderr);
    assert.deepEqual(
      result.actions.map((args) => args[0]),
      ["create", "inspect", "rm", "inspect"],
    );
    assert.deepEqual(result.actions[2], ["rm", "--force", result.id]);
  },
);

test(
  "Zammad reports unverified settlement when cancelled create returns no ID",
  native,
  async (t) => {
    const result = await lifecycle(t, "zammad-create-unknown", "SIGTERM");
    assert.equal(result.code, 143, result.stderr);
    assert.equal(result.state.own.running, false);
    assert.deepEqual(
      result.actions.map((args) => args[0]),
      ["create"],
    );
    assert.match(result.stderr, /full container ID.+settlement is unverified/u);
  },
);
