import assert from "node:assert/strict";
import test from "node:test";
import {
  enqueueDirectTicketRead,
  enqueueTenantDrainWake,
  TENANT_DRAIN_ENQUEUE_TIMEOUT_MS,
  tenantDrainJobId,
} from "../services/control-api/dist/tenant-drain.service.js";

const secret = new TextEncoder().encode(
  "tenant-drain-test-secret-at-least-32-bytes",
);
const tenantId = "10000000-0000-4000-8000-000000000001";

class FakeQueue {
  jobs = new Map();
  addCalls = 0;

  async add(name, data, opts) {
    this.addCalls++;
    const existing = this.jobs.get(opts.jobId);
    if (existing) return existing;
    const job = { name, data, opts, state: "waiting" };
    this.jobs.set(opts.jobId, job);
    return job;
  }

  settle(state) {
    for (const [jobId, job] of this.jobs) {
      job.state = state;
      if (
        (state === "completed" && job.opts.removeOnComplete === true) ||
        (state === "failed" && job.opts.removeOnFail === true)
      ) {
        this.jobs.delete(jobId);
      }
    }
  }
}

function wake(queue, id = tenantId, workType = "delivery", timeoutMs) {
  return enqueueTenantDrainWake(
    queue,
    secret,
    id,
    `${workType}:drain`,
    `${workType}-scheduler`,
    workType,
    timeoutMs,
  );
}

test("10,000 concurrent ordinary wakes coalesce to one active or waiting job", async () => {
  const queue = new FakeQueue();
  await Promise.all(Array.from({ length: 10_000 }, () => wake(queue)));
  assert.equal(queue.jobs.size, 1);
  assert.equal(
    queue.jobs.get(tenantDrainJobId(tenantId, "delivery")).state,
    "waiting",
  );
  assert.equal(
    queue.jobs.get(tenantDrainJobId(tenantId, "delivery")).opts
      .removeOnComplete,
    true,
  );
  assert.equal(
    queue.jobs.get(tenantDrainJobId(tenantId, "delivery")).opts.removeOnFail,
    true,
  );
  assert.equal(queue.addCalls, 10_000);
});

test("ordinary wake can be enqueued again after successful completion and terminal failure", async () => {
  const queue = new FakeQueue();
  await wake(queue);
  const firstJobId = [...queue.jobs.keys()][0];
  const firstToken = queue.jobs.get(firstJobId).data.token;
  queue.settle("completed");
  assert.equal(queue.jobs.size, 0);
  await wake(queue);
  assert.equal(queue.jobs.size, 1);
  assert.equal([...queue.jobs.keys()][0], firstJobId);
  const secondToken = queue.jobs.get(firstJobId).data.token;
  assert.notEqual(secondToken, firstToken);
  assert.equal(queue.jobs.get(firstJobId).state, "waiting");

  queue.settle("failed");
  assert.equal(queue.jobs.size, 0);
  await wake(queue);
  assert.equal(queue.jobs.size, 1);
  assert.equal([...queue.jobs.keys()][0], firstJobId);
  assert.notEqual(queue.jobs.get(firstJobId).data.token, secondToken);
  assert.equal(queue.jobs.get(firstJobId).state, "waiting");
});

test("direct ticket reads retain distinct random job IDs and payloads", async () => {
  const queue = new FakeQueue();
  const read = {
    instanceId: "11000000-0000-4000-8000-000000000001",
    actorId: "12000000-0000-4000-8000-000000000001",
    ticketId: "42",
    connectionId: "13000000-0000-4000-8000-000000000001",
    customerId: "7",
    openedAt: Date.now(),
  };
  await enqueueDirectTicketRead(queue, secret, tenantId, read);
  await enqueueDirectTicketRead(queue, secret, tenantId, read);
  assert.equal(queue.jobs.size, 2);
  assert.equal(new Set(queue.jobs.keys()).size, 2);
  for (const job of queue.jobs.values()) {
    assert.equal(job.name, "direct-ticket-read");
    assert.equal(job.data.tenantId, tenantId);
    assert.equal(job.opts.removeOnComplete, 1000);
    assert.equal(job.opts.removeOnFail, 5000);
  }
});

test("ordinary and direct-ticket enqueue failures are bounded", async () => {
  const queue = {
    addCalls: 0,
    add: async () => {
      queue.addCalls++;
      return new Promise(() => {});
    },
  };
  await assert.rejects(
    () => wake(queue, tenantId, "delivery", 10),
    /Tenant drain enqueue timed out after 10ms/,
  );
  const read = {
    instanceId: "11000000-0000-4000-8000-000000000001",
    actorId: "12000000-0000-4000-8000-000000000001",
    ticketId: "42",
    connectionId: "13000000-0000-4000-8000-000000000001",
    customerId: "7",
    openedAt: Date.now(),
  };
  await assert.rejects(
    () => enqueueDirectTicketRead(queue, secret, tenantId, read, 10),
    /Tenant drain enqueue timed out after 10ms/,
  );
  assert.equal(queue.addCalls, 2);
  assert.equal(TENANT_DRAIN_ENQUEUE_TIMEOUT_MS, 5_000);
});
