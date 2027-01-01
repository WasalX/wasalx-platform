import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import pg from "../services/control-api/node_modules/pg/lib/index.js";
const { Client } = pg;

async function advanceTimersUntilSettled(promise, timers, stepMs, maxTicks = 20) {
  let settled = false;
  const tracked = promise.finally(() => { settled = true; });
  tracked.catch(() => {});
  for (let tick = 0; tick < maxTicks && !settled; tick += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (!settled) timers.tick(stepMs);
  }
  return tracked;
}

test("Meta inbox app constraint is added without a table scan and validated in a later migration", async () => {
  const directory = new URL("../services/control-api/migrations/", import.meta.url);
  const add = "0202_meta_webhook_app_binding.sql";
  const validate = "0203_validate_meta_webhook_app_binding.sql";
  const [addition, validation] = await Promise.all([add, validate].map(file => readFile(new URL(file, directory), "utf8")));
  assert.match(addition, /ADD CONSTRAINT event_inbox_meta_webhook_app CHECK \([\s\S]+?\) NOT VALID;/u);
  assert.doesNotMatch(addition, /VALIDATE CONSTRAINT/u);
  assert.match(validation, /ALTER TABLE public\.event_inbox VALIDATE CONSTRAINT event_inbox_meta_webhook_app;/u);
});

test("migration startup retries only refused connections, never SQL or authentication", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const { connectMigrationDatabase, executeMigrationSql } = await import("../services/control-api/dist/migrate.js?mock-timers");
  const clients = [], closed = [];
  let failures = 4, code = "ECONNREFUSED", queries = 0;
  t.mock.method(Client.prototype, "connect", async function () {
    clients.push(this);
    if (failures-- > 0) throw Object.assign(new Error("connection failure"), { code });
  });
  t.mock.method(Client.prototype, "end", async function () { closed.push(this); });
  t.mock.method(Client.prototype, "query", async () => {
    queries++;
    throw Object.assign(new Error("query failure"), { code: "ECONNREFUSED" });
  });
  const client = await advanceTimersUntilSettled(connectMigrationDatabase("postgresql://localhost/unused"), t.mock.timers, 2_000);
  assert.equal(clients.length, 5);
  assert.notEqual(clients[0], client);
  assert.deepEqual(closed, clients.slice(0, 4));
  assert.equal(new Set(clients).size, 5);
  assert.equal(queries, 0);
  await assert.rejects(executeMigrationSql(client, "SELECT 1"), /query failure/);
  assert.equal(queries, 1);
  assert.equal(clients.length, 5);
  await client.end();

  for (const failureCode of ["28P01", "CERT_HAS_EXPIRED", "ECONNREFUSED"]) {
    clients.length = closed.length = 0;
    failures = 100;
    code = failureCode;
    await assert.rejects(advanceTimersUntilSettled(connectMigrationDatabase("postgresql://localhost/unused"), t.mock.timers, 2_000), { code });
    assert.equal(clients.length, code === "ECONNREFUSED" ? 5 : 1);
    assert.deepEqual(closed, clients);
    assert.equal(new Set(clients).size, clients.length);
  }
});

test("the 0296 upgrade requires its transactional preparation before connecting", async (t) => {
  const { migrate } = await import("../services/control-api/dist/migrate.js");
  t.mock.property(process, "env", { DATABASE_ADMIN_URL: "postgresql://localhost/unused" });
  const connect = t.mock.method(Client.prototype, "connect", async () => assert.fail("unexpected connection"));
  const directory = await mkdtemp(join(tmpdir(), "wasalx-lifecycle-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const lifecycle = join(directory, "0296_tenant_lifecycle_closure.sql");
  const preparation = join(directory, "20270101030953_prepare_access_request_states.sql");
  const concurrent = "-- wasalx:non-transactional\nCREATE INDEX CONCURRENTLY IF NOT EXISTS probe ON tenants(id);";
  const invalid = /must be present and transactional together/u;
  await writeFile(join(directory, "0133_commercial_go_boundaries.sql"), "SELECT 1;");
  await writeFile(lifecycle, "SELECT 1;");
  await assert.rejects(migrate(directory), invalid);
  await writeFile(preparation, concurrent);
  await assert.rejects(migrate(directory), invalid);
  await writeFile(preparation, "SELECT 1;");
  await writeFile(lifecycle, concurrent);
  await assert.rejects(migrate(directory), invalid);
  await rm(lifecycle);
  await assert.rejects(migrate(directory), invalid);
  assert.equal(connect.mock.callCount(), 0);
});
