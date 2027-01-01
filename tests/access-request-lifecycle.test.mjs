import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessRequestLifecycleService } from "../services/control-api/dist/access-request-lifecycle.service.js";
import { TenantProvisioningService, requestHash } from "../services/control-api/dist/tenant-provisioning.service.js";
import { AccessRequestReviewController } from "../services/control-api/dist/public-site.controller.js";
import { PlatformOperatorGuard } from "../services/control-api/dist/platform-operator-auth.js";
import { Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";

const approval = {
  expectedVersion: 1,
  slug: "acme",
  retentionDays: 365,
  deployment: {
    region: "sa-central-1",
    resourceProfile: "small",
    zammadVersion: "7.1.3",
  },
};
const operator = { subject: "synthetic-operator" };

test("a committed tenant keeps approval fenced when linking fails", async () => {
  let approvalState = "PENDING";
  let provisioningCalls = 0;
  const resets = [];
  const operations = {
    async accessRequest() {
      return {
        organization: "Synthetic Organization",
        email: "owner@example.invalid",
        full_name: "Synthetic Owner",
      };
    },
    async beginAccessRequestApproval(_id, _version, key) {
      if (approvalState === "APPROVING" && key !== "first-key") {
        const error = new Error("approval already in progress");
        error.code = "40001";
        throw error;
      }
      approvalState = "APPROVING";
      return { state: "APPROVING", version: 2, tenant_id: null };
    },
    async completeAccessRequestApproval() {
      throw new Error("link response lost after provisioning commit");
    },
    async resetAccessRequestApproval(...args) {
      resets.push(args);
      approvalState = "PENDING";
    },
  };
  const provisioning = {
    async create() {
      provisioningCalls += 1;
      return { tenant_id: "11111111-1111-4111-8111-111111111111" };
    },
  };
  const service = new AccessRequestLifecycleService(operations, provisioning);

  await assert.rejects(
    service.approve("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", approval, {
      idempotencyKey: "first-key",
      operator,
      requestId: "request-1",
    }),
    /link response lost/u,
  );
  assert.equal(provisioningCalls, 1);
  assert.deepEqual(
    resets,
    [],
    "a committed tenant must never trigger an approval reset",
  );

  await assert.rejects(
    service.approve("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", approval, {
      idempotencyKey: "second-key",
      operator,
      requestId: "request-2",
    }),
    (error) => error.code === "40001",
  );
  assert.equal(
    provisioningCalls,
    1,
    "a new idempotency key cannot create a duplicate tenant",
  );
});

test("failed provisioning resets with the begin version compare-and-set", async () => {
  const resets = [];
  const operations = {
    async accessRequest() {
      return {
        organization: "Synthetic Organization",
        email: "owner@example.invalid",
        full_name: "Synthetic Owner",
      };
    },
    async beginAccessRequestApproval() {
      return { state: "APPROVING", version: 7, tenant_id: null };
    },
    async resetAccessRequestApproval(...args) {
      resets.push(args);
    },
  };
  const provisioning = {
    async create() {
      throw new Error("provisioning unavailable");
    },
  };
  const service = new AccessRequestLifecycleService(operations, provisioning);
  await assert.rejects(
    service.approve("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", approval, {
      idempotencyKey: "retryable-key",
      operator,
      requestId: "request-3",
    }),
    /provisioning unavailable/u,
  );
  assert.deepEqual(resets, [
    [
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      7,
      "retryable-key",
      operator,
      "request-3",
    ],
  ]);
});

test("only current workspace managers may resume and the browser supplies only the version", async () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const request = { method: "POST", headers: {}, id: "resume" };
  let roles = ["workspace_manager"];
  const guard = new PlatformOperatorGuard({ authenticate: async () => operator }, new Reflector(), {
    resolveOperatorRoles: async () => roles,
    recordPlatformSecurityAudit: async () => {},
  });
  const context = {
    getClass: () => AccessRequestReviewController,
    getHandler: () => AccessRequestReviewController.prototype.resume,
    switchToHttp: () => ({ getRequest: () => request }),
  };
  assert.equal(await guard.canActivate(context), true);
  const controller = new AccessRequestReviewController({}, { resume: (...args) => args });
  assert.deepEqual(controller.resume(request, id, { expectedVersion: 2 }), [
    id,
    2,
    { operator: request.platformOperator, requestId: "resume" },
  ]);
  for (const body of [
    { expectedVersion: 0 },
    { expectedVersion: 2, decision_key: "replacement" },
    approval,
  ]) {
    assert.throws(
      () => controller.resume(request, id, body),
      (error) => error.getStatus() === 400,
    );
  }
  roles = ["viewer"];
  await assert.rejects(guard.canActivate(context), (error) => error.getStatus() === 403);
});

test("reload replays the exact CREATE receipt before checking changed defaults or issuing another invitation", async () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const tenant = "11111111-1111-4111-8111-111111111111";
  const call = { operator, requestId: "resume" };
  const key = "synthetic-original-decision";
  const { expectedVersion, ...spec } = approval;
  const request = { organization: "Synthetic", full_name: "Owner", email: "owner@example.invalid" };
  const receipt = {
    state: "APPROVING",
    version: expectedVersion + 1,
    decision_key: key,
    spec,
    decision_sha256: requestHash({ action: "APPROVE", requestId: id, ...spec }),
  };
  const operations = {
    async resumeAccessRequestApproval(...args) {
      assert.deepEqual(args, [id, 2, operator, call.requestId]);
      return receipt;
    },
    async accessRequest() {
      return request;
    },
    async beginAccessRequestApproval(...args) {
      assert.deepEqual(args, [id, 2, key, receipt.decision_sha256, operator, call.requestId, spec]);
      return { state: "APPROVING", version: 2, duplicate: true };
    },
    async completeAccessRequestApproval(...args) {
      assert.deepEqual(args, [id, key, tenant, operator, call.requestId]);
      return { state: "ACCEPTED", tenant_id: tenant, version: 3 };
    },
  };
  const replays = [];
  const provisioning = new TenantProvisioningService({
    isConfigured: () => true,
    async replayCreate(input) {
      replays.push(input);
      if (input.requestSha256 !== replays[0].requestSha256)
        throw Object.assign(new Error("Different CREATE payload"), { code: "23505" });
      return { tenant_id: tenant, duplicate: true };
    },
  });
  const lifecycle = new AccessRequestLifecycleService(operations, provisioning);
  const result = await lifecycle.resume(id, 2, call);
  assert.deepEqual(result, { state: "ACCEPTED", tenant_id: tenant, version: 3 });
  assert.deepEqual(replays, [
    {
      ...call,
      idempotencyKey: key,
      approval: { id, version: 2 },
      requestSha256: requestHash({
        action: "CREATE",
        spec: {
          tenant: {
            name: request.organization,
            slug: approval.slug,
            retentionDays: approval.retentionDays,
          },
          owner: { displayName: request.full_name, email: request.email },
          deployment: approval.deployment,
        },
      }),
    },
  ]);
  receipt.spec = { ...spec, deployment: { ...spec.deployment, region: "different" } };
  await assert.rejects(lifecycle.resume(id, 2, call), (error) => error.getStatus() === 409);
  assert.equal(replays.length, 1);

  // A CREATE under the same key, actor and owner cannot override the approved slug.
  receipt.legacy_tenant = tenant;
  operations.beginAccessRequestApproval = () => assert.fail("legacy decisions must never restart");
  receipt.spec = { ...spec, slug: "different-workspace" };
  await assert.rejects(lifecycle.resume(id, 2, call), (error) => error.getStatus() === 409);
  assert.equal(replays.length, 1);
  receipt.spec = spec;
  for (const spelling of [id.toUpperCase(), `A${id.slice(1)}`, id]) {
    receipt.decision_sha256 = requestHash({ action: "APPROVE", requestId: spelling, ...spec });
    if (spelling !== id)
      await assert.rejects(lifecycle.resume(id, 2, call), (error) => error.getStatus() === 409);
    const controller = new AccessRequestReviewController(operations, lifecycle);
    assert.deepEqual(await controller.resume(
      { platformOperator: operator, id: call.requestId }, spelling, { expectedVersion: 2 },
    ), result);
    assert.equal(replays.at(-1).requestSha256, replays[0].requestSha256);
  }
  request.email = "another@example.invalid";
  await assert.rejects(lifecycle.resume(id, 2, call), (error) => error.getStatus() === 409);
  assert.notEqual(replays.at(-1).requestSha256, replays[0].requestSha256);
  request.email = "owner@example.invalid";
  for (const replay of [null, { tenant_id: id }]) {
    const missing = new TenantProvisioningService({ isConfigured: () => true, replayCreate: async () => replay });
    await assert.rejects(new AccessRequestLifecycleService(operations, missing).resume(id, 2, call),
      (error) => error.getStatus() === 409);
  }
});
