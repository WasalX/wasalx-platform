import assert from "node:assert/strict";
import test from "node:test";
import { lifecycle, native } from "./ci-browser-runtime-fixture.mjs";

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(
    `Bash-entry ${signal} settles only the owned container before fixtures`,
    native,
    async (t) => {
      const result = await lifecycle(t, "running", signal);
      assert.equal(result.code, signal === "SIGINT" ? 130 : 143, result.stderr);
      assert.equal(result.signal, null);
      assert.equal(result.state.own, null);
      const remove = result.actions.findIndex(
        (args) => args[0] === "rm" && args.at(-1) === result.id,
      );
      const fixtures = result.actions.findIndex((args) => args[0] === "ps");
      assert(remove > 0 && fixtures > remove);
      assert.deepEqual(result.actions[remove], ["rm", "--force", result.id]);
      assert.equal(result.actions.at(-1)[0], "rm");
    },
  );
}

for (const mode of ["inventory-changed", "inventory-unreadable"]) {
  test(
    `managed cleanup keeps the launch identity with ${mode}`,
    native,
    async (t) => {
      const result = await lifecycle(t, mode, "SIGTERM");
      assert.equal(result.code, 143, result.stderr);
      assert.equal(result.state.own, null, result.stderr);
      const removal = result.actions.find(
        (args) => args[0] === "rm" && args.at(-1) === result.id,
      );
      assert.deepEqual(removal, ["rm", "--force", result.id]);
      assert.doesNotMatch(result.stderr, /settlement is unverified/u);
    },
  );
}

test(
  "SIGTERM removes the managed browser when Docker start is in flight",
  native,
  async (t) => {
    const result = await lifecycle(t, "managed-start-in-flight", "SIGTERM");
    assert.equal(result.code, 143, result.stderr);
    assert.equal(result.state.own, null);
    const remove = result.actions.findIndex(
      (args) => args[0] === "rm" && args.at(-1) === result.id,
    );
    assert.deepEqual(result.actions[remove], ["rm", "--force", result.id]);
    assert.equal(result.actions[remove + 1][0], "inspect");
  },
);

test(
  "SIGTERM during CPU inspection settles the created container without starting it",
  native,
  async (t) => {
    const result = await lifecycle(t, "slow-cpu-inspect", "SIGTERM");
    assert.equal(result.code, 143, result.stderr);
    assert.equal(result.state.own, null);
    assert(!result.actions.some((args) => args[0] === "start"));
    assert(
      result.duration < 2_500,
      `CPU-inspect cancellation took ${result.duration}ms`,
    );
  },
);

test(
  "SIGTERM removes the outer container before bounded slow fixture cleanup",
  native,
  async (t) => {
    const result = await lifecycle(t, "slow-fixtures", "SIGTERM");
    assert.equal(result.code, 143, result.stderr);
    assert.equal(result.state.own, null);
    assert.match(result.stderr, /settlement is unverified/u);
    assert(
      result.duration < 2_500,
      `SIGTERM cleanup took ${result.duration}ms`,
    );
  },
);

test(
  "cancellation during create never starts or adopts a container by name",
  native,
  async (t) => {
    const result = await lifecycle(t, "create-pending", "SIGINT");
    assert.equal(result.code, 130, result.stderr);
    assert.equal(result.state.own.running, false);
    assert.match(
      result.stderr,
      /full container ID was captured; settlement is unverified/u,
    );
    assert.deepEqual(
      result.actions.map((args) => args[0]),
      ["create"],
    );
  },
);
