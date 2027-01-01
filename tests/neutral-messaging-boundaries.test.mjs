import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const migration = (name) =>
  readFile(
    new URL(`../services/control-api/migrations/${name}`, import.meta.url),
    "utf8",
  );
const source = (name) =>
  readFile(
    new URL(`../services/control-api/src/${name}`, import.meta.url),
    "utf8",
  );

test("neutral route resolution fails closed on token collisions and excludes paused legacy routes", async () => {
  const sql = await migration(
    "20261231120000_messaging_webhook_route_resolver.sql",
  );
  assert.match(sql, /WITH candidates AS \(/u);
  assert.match(sql, /count\(\*\) FROM candidates\)=1/u);
  assert.match(sql, /count\(\*\) FROM matches\)=1/u);
  assert.match(sql, /legacy\.state='ACTIVE'/u);
  assert.doesNotMatch(sql, /legacy\.state IN \('ACTIVE','PAUSED'\)/u);
});

test("capability snapshots have database validation and update immutability", async () => {
  const sql = await migration(
    "20261231120001_delivery_capability_snapshot.sql",
  );
  assert.match(sql, /delivery_outbox_messaging_capability_snapshot_check/u);
  assert.match(sql, /delivery_outbox_capability_snapshot_immutable/u);
  assert.match(sql, /delivery capability snapshots are immutable/u);
  assert.match(sql, /jsonb_object_keys\(value\)/u);
  assert.match(sql, /9007199254740991/u);
  assert.match(
    sql,
    /GRANT EXECUTE ON FUNCTION app\.is_valid_channel_capabilities\(jsonb\)[\s\S]*wasalx_meta_transition_executor/u,
  );
});

test("neutral ingress binds every supported Meta phone-number shape", async () => {
  const controller = await source("webhook-ingress.controller.ts");
  assert.match(controller, /validateMetaBody\(body,true\)/u);
  assert.match(controller, /metaExternalKeys\(validated,true\)/u);
  assert.match(controller, /recipient\?\.phone_number_id/u);
  assert.match(controller, /metadata\?\.phoneNumberId/u);
  assert.match(controller, /legacy\.tenant_id!==neutral\.tenant_id/u);
  assert.match(controller, /legacy\.provider!=="META"/u);
  assert.match(controller, /selectMetaAppByReference/u);
});

test("worker capability parsing records a per-delivery terminal error", async () => {
  const repository = await readFile(
    new URL("../services/connector-worker/src/repository.ts", import.meta.url),
    "utf8",
  );
  const processor = await readFile(
    new URL("../services/connector-worker/src/processor.ts", import.meta.url),
    "utf8",
  );
  assert.match(repository, /deliveryCapabilityFields/u);
  assert.match(processor, /capabilitySnapshotError/u);
  assert.match(processor, /CAPABILITY_SNAPSHOT_INVALID/u);
  assert.match(processor, /Promise\.allSettled\(invalidJobs/u);
});
