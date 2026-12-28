import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseService } from "../services/control-api/dist/database.service.js";

const tenantId = "10000000-0000-4000-8000-000000000001";

function service(query) {
  const released = [];
  const database = Object.create(DatabaseService.prototype);
  database.pool = {
    connect: async () => ({ query, release: (error) => released.push(error) }),
  };
  return { database, released };
}

test("a busy pool refuses a waiting request instead of queueing it without a limit", async (t) => {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = "postgresql://synthetic@127.0.0.1:1/synthetic";
  t.after(() => {
    if (previous === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previous;
  });
  const database = new DatabaseService();
  t.after(() => database.onModuleDestroy());
  assert.equal(database.pool.options.connectionTimeoutMillis, 15_000);
});

test("a connection that cannot roll back is discarded and the first error is reported", async () => {
  const lost = new Error("connection lost");
  const { database, released } = service(async (sql) => {
    if (sql === "ROLLBACK") throw lost;
    return { rows: [], rowCount: 0 };
  });
  const first = new Error("statement failed");
  await assert.rejects(
    database.withTenant(tenantId, async () => {
      throw first;
    }),
    (error) => error === first,
  );
  assert.deepEqual(released, [lost]);
});

test("a connection that rolled back returns to the pool", async () => {
  const statements = [];
  const { database, released } = service(async (sql) => {
    statements.push(sql);
    return { rows: [], rowCount: 0 };
  });
  await assert.rejects(
    database.withTenant(tenantId, async () => {
      throw new Error("statement failed");
    }),
    /statement failed/u,
  );
  assert.equal(statements.at(-1), "ROLLBACK");
  assert.deepEqual(released, [undefined]);
});

test("an invitation whose connection cannot roll back discards it and reports the first error", async () => {
  const lost = new Error("connection lost");
  const { database, released } = service(async (sql) => {
    if (sql === "ROLLBACK") throw lost;
    return { rows: [{ invited_email: "invited@example.test" }], rowCount: 1 };
  });
  const first = new Error("account creation failed");
  await assert.rejects(
    database.withInvitationAccount("synthetic-token-hash", async () => {
      throw first;
    }),
    (error) => error === first,
  );
  assert.deepEqual(released, [lost]);
});
