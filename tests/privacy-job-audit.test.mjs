import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseError } from "pg";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { WorkspaceClosureService } from "../services/control-api/dist/workspace-closure.service.js";

test("privacy failures persist only known reason codes, including on the last attempt", async () => {
  const writes = [];
  const repository = new PrivacyRepository({
    connect: async () => ({
      query: async (sql, values) => {
        if (sql.includes("app.fail_privacy_job")) {
          writes.push(values[4]);
          return { rows: [{ failed: true }] };
        }
        if (sql.includes("INSERT INTO audit_events")) writes.push(values[3]);
        return { rows: [] };
      },
      release() {},
    }),
  });
  const job = {
    id: "synthetic-job",
    tenantId: "synthetic-tenant",
    fencingToken: 3,
  };
  for (const [input, expected] of [
    ["LEGAL_HOLD_ACTIVE", "LEGAL_HOLD_ACTIVE"],
    ["MEDIA_STORAGE_HTTP_EXHAUSTED", "MEDIA_STORAGE_HTTP_EXHAUSTED"],
    ["MEDIA_STORAGE_15555550123", "PRIVACY_UNEXPECTED_FAILURE"],
    ["PRIVACY_STORAGE_person@example.invalid", "PRIVACY_UNEXPECTED_FAILURE"],
  ]) {
    const legalHold = input === "LEGAL_HOLD_ACTIVE";
    assert.equal(
      await repository.fail(job, "lease", {
        code: input,
        retryable: false,
        legalHold,
        safeError: "Synthetic detail outside the audit log",
      }),
      true,
    );
    assert.deepEqual(writes.splice(0), [
      expected,
      { code: expected, retryable: false, legal_hold: legalHold },
    ]);
  }
});

test("workspace closure logs only safe codes for returned, thrown and sign-in failures", async (t) => {
  const timestamp = "2026-10-16T10:00:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(timestamp) });
  const detail = "private diagnostic for person@example.invalid +15555550123";
  const operations = {
    advanceWorkspaceClosures: async () => ({ failed: 1, error_code: "23505" }),
  };
  const providers = { enabled: false };
  const forgotten = [];
  const tenantId = "10000000-0000-4000-8000-000000000001";
  const service = new WorkspaceClosureService(
    operations,
    {
      closedCompanySignIns: async () => [tenantId],
      forgetClosedCompanySignIn: async (id) => forgotten.push(id),
    },
    providers,
  );
  const stderr = t.mock.method(process.stderr, "write", () => true);
  await service.tick();
  operations.advanceWorkspaceClosures = async () => ({
    failed: 1,
    error_code: detail,
  });
  await service.tick();
  operations.advanceWorkspaceClosures = async () => {
    throw Object.assign(new DatabaseError(detail, 0, "error"), {
      code: "08006",
    });
  };
  await service.tick();
  providers.enabled = true;
  const untrusted = ["15555550123", "ALICE", "12345", "08006"];
  for (const code of [...untrusted, "ECONNRESET"]) {
    const fail = async () => {
      throw Object.assign(new Error(detail), { code });
    };
    operations.advanceWorkspaceClosures = fail;
    providers.remove = fail;
    await service.tick();
  }
  assert.deepEqual(forgotten, []);
  operations.advanceWorkspaceClosures = async () => ({ failed: 0 });
  providers.remove = async () => {};
  await service.tick();
  assert.deepEqual(forgotten, [tenantId]);
  const lines = stderr.mock.calls.map(({ arguments: [line] }) => String(line));
  stderr.mock.restore();
  assert.doesNotMatch(
    lines.join(""),
    /private diagnostic|person@|15555550123|ALICE|12345/u,
  );
  const log = (event, code) => ({
    timestamp,
    level: "error",
    event: `workspace_closure.${event}`,
    error_code: code,
  });
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [
      log("step_failed", "23505"),
      log("step_failed", "UNKNOWN_ERROR"),
      log("advance_failed", "08006"),
      ...untrusted.flatMap(() => [
        log("advance_failed", "UNKNOWN_ERROR"),
        log("sign_in_failed", "UNKNOWN_ERROR"),
      ]),
      log("advance_failed", "ECONNRESET"),
      log("sign_in_failed", "ECONNRESET"),
    ],
  );
});
