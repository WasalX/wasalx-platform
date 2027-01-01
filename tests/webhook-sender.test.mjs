import assert from "node:assert/strict";
import test from "node:test";
import { WEBHOOK_RETRY_SECONDS } from "../packages/core/dist/developer-api.js";
import { WebhookDeliveryRepository } from "../services/connector-worker/dist/services/connector-worker/src/webhook-sender.js";

// Exercise the decisions passed to PostgreSQL. The real role/lease races run in developer-access-postgres.
async function finish({ failures, probe = false, delivered = false, stale = false, exhausted = false }) {
  const writes = {};
  const client = {
    release() {},
    async query(sql, args) {
      if (sql.startsWith("SELECT consecutive_failures")) return { rows: [{
        failures, url: "https://hooks.example.com/", failure_threshold: 4,
        revision: "v1", circuit_state: probe ? "HALF_OPEN" : "CLOSED",
      }] };
      if (sql.startsWith("UPDATE webhook_deliveries")) {
        writes.delivery = args.slice(3);
        return { rowCount: stale ? 0 : 1 };
      }
      if (sql.startsWith("UPDATE webhook_endpoints")) writes.health = args.slice(2);
      if (sql.includes("app.raise_notification")) writes.alert = "raise";
      if (sql.includes("app.resolve_notification")) writes.alert = "resolve";
      return { rows: [] };
    },
  };
  const repository = new WebhookDeliveryRepository({ connect: async () => client });
  await repository.finish("tenant", "lease", {
    id: "delivery", endpointId: "endpoint", probe, revision: "v1",
    attempts: exhausted ? WEBHOOK_RETRY_SECONDS.length + 1 : 1,
  }, { delivered, responseStatus: delivered ? 204 : 500, errorCode: delivered ? null : "HTTP_ERROR", durationMs: 9 });
  return writes;
}

test("alert once, open at threshold, reopen failed probes and resolve on recovery", async () => {
  const warning = await finish({ failures: 2 });
  assert.equal(warning.alert, "raise");
  assert.deepEqual(warning.health, [false, 9, true, false]);
  const opened = await finish({ failures: 3, exhausted: true });
  assert.equal(opened.alert, undefined);
  assert.deepEqual(opened.health, [false, 9, true, true]);
  assert.deepEqual(opened.delivery, ["DEAD_LETTER", 0, 500, "HTTP_ERROR", 9]);
  assert.deepEqual((await finish({ failures: 1, probe: true })).health, [false, 9, true, true]);
  const recovered = await finish({ failures: 4, probe: true, delivered: true });
  assert.deepEqual(recovered.health, [true, 9, true, false]);
  assert.equal(recovered.alert, "resolve");
  assert.equal((await finish({ failures: 2, stale: true })).health, undefined);
});
