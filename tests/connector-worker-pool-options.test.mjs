import assert from "node:assert/strict";
import test from "node:test";
import { connectorWorkerPoolOptions } from "../services/connector-worker/dist/services/connector-worker/src/pool-options.js";

test("connector worker keeps scheduler connections warm and bounds acquisition", () => {
  assert.ok(connectorWorkerPoolOptions.idleTimeoutMillis > 15_000);
  assert.equal(connectorWorkerPoolOptions.idleTimeoutMillis, 60_000);
  assert.equal(connectorWorkerPoolOptions.connectionTimeoutMillis, 15_000);
});
