import assert from "node:assert/strict";
import test from "node:test";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";
import { WorkspaceClosureController } from "../services/control-api/dist/workspace-closure.controller.js";
import { WorkspaceClosureService } from "../services/control-api/dist/workspace-closure.service.js";
import { PLATFORM_PERMISSION } from "../services/control-api/dist/platform-operator-auth.js";

const tenantId = "73000000-0000-4000-8000-000000002222";
const operator = { subject: "synthetic-owner" };
const request = { id: "storage-check", platformOperator: operator };

test("only the guarded retry route accepts the operator's versioned action", async () => {
  const path = `tenants/${tenantId}/closure`;
  assert.equal(allowedPlatformProxyRoute("GET", path), true);
  assert.equal(allowedPlatformProxyRoute("POST", path + "/retry"), true);
  assert.equal(allowedPlatformProxyRoute("GET", path + "/retry"), false);
  assert.equal(
    Reflect.getMetadata("path", WorkspaceClosureController),
    "platform/v1/tenants/:tenantId/closure",
  );
  const retry = WorkspaceClosureController.prototype.retry;
  assert.equal(Reflect.getMetadata("path", retry), "retry");
  assert.equal(
    Reflect.getMetadata(PLATFORM_PERMISSION, retry),
    "workspaces:close",
  );
  const controller = new WorkspaceClosureController({
    async changeWorkspaceClosure() {
      throw Object.assign(new Error(), { code: "55000" });
    },
  });
  await assert.rejects(
    controller.retry(request, tenantId, { expectedVersion: 0 }),
    (error) => error.getStatus() === 400,
  );
  await assert.rejects(
    controller.retry(request, tenantId, { expectedVersion: 4 }),
    (error) => error.getStatus() === 409,
  );
});

test("status, retry and the worker share both server-side storage gates", async (t) => {
  const enabled = "WORKSPACE_STORAGE_REMOVAL_ENABLED";
  const proof = "WORKSPACE_STORAGE_REMOVAL_PRODUCTION_READY";
  const original = {
    [enabled]: process.env[enabled],
    [proof]: process.env[proof],
  };
  t.after(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const calls = [];
  const operations = Object.create(PlatformOperationsRepository.prototype);
  operations.jsonFunction = async (sql, values) => {
    calls.push([sql, values]);
    return { failed: 0 };
  };
  const controller = new WorkspaceClosureController(operations);
  const worker = new WorkspaceClosureService(
    operations,
    {},
    { enabled: false },
  );
  for (const [flag, proven, ready] of [
    ["false", "false", false],
    ["true", "false", false],
    ["false", "true", false],
    ["TRUE", "true", false],
    ["true", "true", true],
  ]) {
    process.env[enabled] = flag;
    process.env[proof] = proven;
    await controller.status(request, tenantId);
    await controller.retry(request, tenantId, {
      expectedVersion: 5,
      removeStorage: !ready,
      storage_removal_ready: !ready,
    });
    await worker.tick();
    assert.deepEqual(calls.splice(0), [
      [
        "SELECT app.operator_workspace_closure($1,$2,$3,$4) AS result",
        [tenantId, operator.subject, request.id, ready],
      ],
      [
        "SELECT app.operator_change_workspace_closure($1,$2,$3,$4,$5,$6) AS result",
        [tenantId, "RETRY", 5, operator.subject, request.id, ready],
      ],
      ["SELECT app.advance_workspace_closures(20,$1) AS result", [ready]],
    ]);
  }
});
