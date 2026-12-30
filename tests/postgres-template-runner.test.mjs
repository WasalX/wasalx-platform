import assert from "node:assert/strict";
import test from "node:test";
import {
  databaseUrlFor,
  postgresWorkerCount,
  quotePostgresIdentifier,
  runBoundedScenarioPool,
} from "../scripts/postgres-template-runner.mjs";

test("PostgreSQL worker count is bounded by CPU count and validates overrides", () => {
  assert.equal(postgresWorkerCount(undefined, 1), 1);
  assert.equal(postgresWorkerCount(undefined, 8), 4);
  assert.equal(postgresWorkerCount("2", 8), 2);
  assert.throws(() => postgresWorkerCount("0", 8), /positive integer/u);
  assert.throws(() => postgresWorkerCount("many", 8), /positive integer/u);
});

test("template database helpers produce safe identifiers and database URLs", () => {
  assert.equal(quotePostgresIdentifier("worker_1"), '"worker_1"');
  assert.equal(quotePostgresIdentifier('worker"1'), '"worker""1"');
  assert.equal(
    databaseUrlFor("postgres://user:pass@example.test/source", "worker_1"),
    "postgres://user:pass@example.test/worker_1",
  );
  assert.throws(() => quotePostgresIdentifier(""), /identifier/u);
});

test("bounded PostgreSQL worker pool never exceeds configured concurrency", async () => {
  let active = 0;
  let peak = 0;
  const results = await runBoundedScenarioPool(
    ["a", "b", "c", "d", "e"],
    2,
    async (scenario) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return scenario.toUpperCase();
    },
  );
  assert.equal(peak, 2);
  assert.deepEqual(results, ["A", "B", "C", "D", "E"]);
});

test("bounded PostgreSQL worker pool propagates the first failure", async () => {
  await assert.rejects(
    runBoundedScenarioPool(["ok", "bad", "later"], 2, async (scenario) => {
      if (scenario === "bad") throw new Error("scenario failed");
      return scenario;
    }),
    /scenario failed/u,
  );
});
