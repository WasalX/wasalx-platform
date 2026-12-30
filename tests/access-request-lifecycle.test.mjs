import assert from "node:assert/strict";
import { test } from "node:test";
import { AccessRequestLifecycleService } from "../services/control-api/dist/access-request-lifecycle.service.js";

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
