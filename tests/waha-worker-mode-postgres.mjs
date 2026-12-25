import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  NestFactory,
  Reflector,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import {
  assertPlatformOperatorClaims,
  PlatformOperatorAuthService,
} from "../services/control-api/dist/platform-operator-auth.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";
import { WahaWorkersController } from "../services/control-api/dist/waha-workers.controller.js";
import { WahaWorkersService } from "../services/control-api/dist/waha-workers.service.js";

export async function verifyWahaWorkerModeIdempotency(adminUrl, operatorUrl) {
  const admin = new Client({
    connectionString: adminUrl,
    statement_timeout: 10_000,
  });
  const workerKey = `fixture-mode-race-${randomUUID()}`;
  const subject = `${workerKey}-operator`;
  const now = 1_800_000_000;
  const authorization = "Bearer synthetic-platform-operator";
  const auth = {
    authenticate: async (header) => {
      assert.equal(header, authorization);
      return assertPlatformOperatorClaims(
        {
          sub: subject,
          email: "operator@example.invalid",
          platform_role: "platform_operator",
          amr: ["mfa"],
          auth_time: now,
        },
        now,
        900,
      );
    },
  };
  class WorkerModeModule {}
  Module({
    controllers: [WahaWorkersController],
    providers: [
      Reflector,
      WahaWorkersService,
      { provide: PlatformOperatorAuthService, useValue: auth },
      {
        provide: PlatformOperationsRepository,
        useValue: { resolveOperatorRoles: async () => ["workspace_manager"] },
      },
    ],
  })(WorkerModeModule);

  const saved = {
    DATABASE_POOL_SIZE: process.env.DATABASE_POOL_SIZE,
    WAHA_OPERATOR_DATABASE_URL: process.env.WAHA_OPERATOR_DATABASE_URL,
  };
  const adapter = new FastifyAdapter();
  let app;
  let pending;
  await admin.connect();
  try {
    process.env.DATABASE_POOL_SIZE = "2";
    process.env.WAHA_OPERATOR_DATABASE_URL = operatorUrl;
    app = await NestFactory.create(WorkerModeModule, adapter, {
      logger: false,
      abortOnError: false,
    });
    await app.init();
    await adapter.getInstance().ready();

    const {
      rows: [worker],
    } = await admin.query(
      `INSERT INTO waha_workers (worker_key, engine, base_url, secret_reference, capacity, version)
       VALUES ($1, 'GOWS', 'https://waha.example.invalid', 'secret://fixture/worker-mode-race', 10, 7)
       RETURNING id`,
      [workerKey],
    );
    const key = randomUUID();
    const patch = () =>
      app.inject({
        method: "PATCH",
        url: `/platform/v1/waha-workers/${workerKey}/mode`,
        headers: { authorization, "idempotency-key": key },
        payload: {
          version: 7,
          lifecycleState: "DRAINING",
          rolloutMode: "STABLE",
          reason: "Fixture maintenance",
        },
      });
    await admin.query("BEGIN");
    try {
      await admin.query(
        "SELECT id FROM waha_workers WHERE id = $1 FOR UPDATE",
        [worker.id],
      );
      pending = Promise.allSettled([patch(), patch()]);
      // Keep the first receipt uncommitted until the other PATCH waits on its unique key.
      const deadline = performance.now() + 8_000;
      let contending;
      do {
        const { rows } = await admin.query(`
          SELECT EXISTS (
            SELECT 1 FROM pg_locks writer
            JOIN pg_locks replay ON replay.pid <> writer.pid
            WHERE writer.locktype = 'transactionid' AND NOT writer.granted
              AND replay.locktype = 'transactionid' AND NOT replay.granted
              AND pg_backend_pid() = ANY(pg_blocking_pids(writer.pid))
              AND writer.pid = ANY(pg_blocking_pids(replay.pid))
          ) AS contending
        `);
        contending = rows[0].contending;
      } while (!contending && performance.now() < deadline);
      assert.ok(
        contending,
        "Both PATCH requests must contend for the same receipt",
      );
    } finally {
      await admin.query("ROLLBACK");
    }
    const [first, second] = (await pending).map((result) => {
      if (result.status === "rejected") throw result.reason;
      assert.equal(result.value.statusCode, 200);
      return result.value.json();
    });
    assert.deepEqual(second, first);
    assert.equal(first.version, 8);
    assert.equal(first.lifecycleState, "DRAINING");
    assert.deepEqual(
      (
        await admin.query(
          "SELECT version::int, lifecycle_state FROM waha_workers WHERE id = $1",
          [worker.id],
        )
      ).rows,
      [{ version: 8, lifecycle_state: "DRAINING" }],
    );
    assert.deepEqual(
      (
        await admin.query(
          `SELECT (safe_metadata->>'version')::int AS version, actor_id
           FROM waha_worker_events WHERE waha_worker_id = $1 AND action = 'worker.mode_changed'`,
          [worker.id],
        )
      ).rows,
      [{ version: 8, actor_id: subject }],
    );
    return { parallelPatches: 2, modeChanges: 1, auditRows: 1 };
  } finally {
    try {
      await pending;
      await app?.close();
      await admin.query(
        "DELETE FROM platform_metering_operator_requests WHERE operator_subject = $1",
        [subject],
      );
      await admin.query("DELETE FROM waha_workers WHERE worker_key = $1", [
        workerKey,
      ]);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await admin.end();
    }
  }
}
