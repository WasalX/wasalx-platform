import assert from "node:assert/strict";
import test from "node:test";
import {
  clampConcurrency,
  runBounded,
} from "../services/control-api/dist/bounded-concurrency.js";
import { HelpDeskTimeZoneService } from "../services/control-api/dist/help-desk-time-zone.service.js";
import { NativeMembershipService } from "../services/control-api/dist/native-membership.service.js";
import { NativeRoutingSyncService } from "../services/control-api/dist/native-routing-sync.service.js";

const instance = "11000000-0000-4000-8000-000000000001";
const tenants = Array.from(
  { length: 25 },
  (_, index) =>
    `10000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
);
const stalled = tenants[0];
const healthy = tenants.slice(1);
const secrets = {
  resolveCredentials: async () => ({
    jwtSecret: "s".repeat(32),
    apiToken: "synthetic-token",
  }),
};
const linked = {
  id: instance,
  base_url: "https://native.example.test",
  service_secret_reference: "synthetic",
  state: "WORKING",
  wanted: "Asia/Riyadh",
};

const workers = {
  membership: {
    Service: NativeMembershipService,
    limit: 4,
    pinsConnection: true,
    discover: "pendingNativeMembershipTenants",
    row: (tenantId) => ({
      tenant_id: tenantId,
      user_id: "20000000-0000-4000-8000-000000000001",
      oidc_subject: "synthetic",
      email: "member@example.test",
      display_name: "Member",
      role: "agent",
      member_state: "ACTIVE",
      revision: 1,
      native_user_id: null,
      requested_native_user_id: null,
      applied_revision: 0,
      sync_state: "PENDING",
      zammad_instance_id: null,
    }),
    query(row, sql, values) {
      if (sql.includes("waiting_invitation_teams")) return [];
      if (sql.includes("SKIP LOCKED"))
        return row.sync_state === "PENDING" ? [{ ...row }] : [];
      if (sql.startsWith("SELECT * FROM native_membership_projections"))
        return [{ ...row }];
      if (sql.includes("sync_state='UNAVAILABLE'"))
        row.sync_state = "UNAVAILABLE";
      if (sql.includes("sync_state='READY'"))
        Object.assign(row, { sync_state: "READY", native_user_id: values[2] });
      return [];
    },
    reply: () => ({ state: "READY", native_user_id: "12", revision: 1 }),
    synced: (row) => row.sync_state === "READY",
    unsettled: (row) => assert.equal(row.sync_state, "UNAVAILABLE"),
  },
  routing: {
    Service: NativeRoutingSyncService,
    limit: 4,
    pinsConnection: false,
    discover: "pendingNativeRoutingTenants",
    row: (tenantId) => ({
      tenant_id: tenantId,
      zammad_instance_id: instance,
      desired_revision: 1,
      applied_revision: 0,
      desired_sha256: "a".repeat(64),
      desired_manifest: {
        group_references: [],
        assignments: [],
        department_defaults: [],
        client_routing: null,
      },
      department_defaults: [],
      sync_state: "PENDING",
      next_action: "APPLY",
      attempted_request: null,
      claim_id: null,
      claim_expires_at: null,
      last_checked_at: new Date(),
    }),
    query(row, sql, values) {
      if (sql.startsWith("SELECT * FROM native_routing_projections"))
        return [{ ...row }];
      if (sql.includes("SET claim_id=$2")) row.claim_id = values[1];
      if (sql.includes("sync_state='APPLYING'"))
        Object.assign(row, {
          sync_state: "APPLYING",
          attempted_request: values[1],
        });
      if (sql.includes("SET sync_state=$2,safe_retry=$3"))
        Object.assign(row, { sync_state: values[1], next_action: values[3] });
      if (sql.includes("SET applied_revision=$2")) row.sync_state = values[3];
      return [];
    },
    reply: (sent) => ({
      schema_version: 1,
      tenant_id: sent.tenant_id,
      instance_id: sent.instance_id,
      revision: sent.revision,
      desired_sha256: sent.desired_sha256,
      observed_sha256: sent.desired_sha256,
      applied_revision: sent.revision,
      state: "SYNCED",
      items: [],
    }),
    synced: (row) => row.sync_state === "SYNCED",
    unsettled: (row) =>
      assert.deepEqual(
        [row.sync_state, row.next_action],
        ["OUTCOME_UNKNOWN", "CHECK"],
      ),
  },
  time_zone: {
    Service: HelpDeskTimeZoneService,
    limit: 2,
    pinsConnection: true,
    discover: "pendingHelpDeskTimeZoneTenants",
    row: () => ({ zammad_instance_id: instance, time_zone: null, attempts: 0 }),
    query(row, sql, values) {
      if (sql.startsWith("SELECT zammad_instance_id")) return [{ ...row }];
      if (sql.includes("attempts=attempts+1")) row.attempts++;
      if (sql.includes("time_zone=$3")) row.time_zone = values[2];
      return [];
    },
    reply: () => ({}),
    synced: (row) => row.time_zone === linked.wanted,
    unsettled: (row) =>
      assert.deepEqual([row.time_zone, row.attempts], [null, 1]),
  },
};

/** Runs the real service against an in-memory database; every help desk request waits until the test answers it. */
function harness(t, names, { rejects } = {}) {
  const requests = new Map();
  const logs = [];
  const pool = { open: 0, peak: 0 };
  const stats = {};
  const services = {};
  for (const name of names) {
    const worker = workers[name];
    const rows = new Map(
      tenants.map((tenantId) => [tenantId, worker.row(tenantId)]),
    );
    stats[name] = { rows, active: new Set(), peak: 0, runs: [] };
    const database = {
      // Discovery repeats two tenants: neither may run twice.
      [worker.discover]: async () => [...tenants, stalled, healthy[0]],
      pendingInvitationTeamTenants: async () => [],
      async withTenant(tenantId, operation) {
        if (tenantId === rejects)
          throw new Error(`Synthetic failure for ${tenantId}`);
        pool.peak = Math.max(pool.peak, ++pool.open);
        const query = async (sql, values) => {
          if (sql.includes("lock_current_active_tenant"))
            return { rows: [{ active: true }] };
          if (sql.includes("FROM zammad_instances") && sql.startsWith("SELECT"))
            return { rows: [linked] };
          return { rows: worker.query(rows.get(tenantId), sql, values) };
        };
        try {
          return await operation({ query });
        } finally {
          pool.open--;
        }
      },
    };
    const service = new worker.Service(database, secrets);
    const syncTenant = service.syncTenant.bind(service);
    service.syncTenant = async (tenantId) => {
      const { active, runs } = stats[name];
      assert(!active.has(tenantId), "one tenant ran in two slots");
      active.add(tenantId);
      runs.push(tenantId);
      stats[name].peak = Math.max(stats[name].peak, active.size);
      try {
        return await syncTenant(tenantId);
      } finally {
        active.delete(tenantId);
      }
    };
    services[name] = service;
  }
  const byPath = {
    membership: "membership",
    "routing/configuration": "routing",
    "workspace/settings": "time_zone",
  };
  t.mock.method(globalThis, "fetch", (url, { body }) => {
    const name = byPath[new URL(url).pathname.replace("/api/v1/wasalx/", "")];
    const sent = JSON.parse(body);
    const { promise, resolve, reject } = Promise.withResolvers();
    const id = `${name}:${sent.tenant_id}`;
    assert(!requests.has(id), "one tenant had two requests in flight");
    requests.set(id, {
      tenantId: sent.tenant_id,
      answer() {
        requests.delete(id);
        resolve(Response.json(workers[name].reply(sent)));
      },
      fail() {
        requests.delete(id);
        reject(new Error("Synthetic timeout"));
      },
    });
    return promise;
  });
  t.mock.method(process.stderr, "write", (line) => {
    logs.push(String(line));
    return true;
  });
  /** Answers one healthy request at a time until only the stalled tenant is waiting. */
  const drainHealthy = async () => {
    for (;;) {
      await settle();
      const request = [...requests.values()].find(
        ({ tenantId }) => tenantId !== stalled,
      );
      if (!request) return;
      request.answer();
    }
  };
  return { services, stats, requests, logs, pool, drainHealthy };
}

/** Lets every promise that can continue without a new help desk answer do so. */
async function settle() {
  for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
}

for (const [name, worker] of Object.entries(workers)) {
  test(`${name}: a stalled tenant holds one slot while the other 24 finish`, async (t) => {
    const { services, stats, requests, pool, drainHealthy } = harness(t, [
      name,
    ]);
    let finished = false;
    const drain = services[name].drain().then(() => {
      finished = true;
    });
    await settle();
    assert.equal(requests.size, worker.limit);
    assert.equal(pool.open, worker.pinsConnection ? worker.limit : 0);
    await drainHealthy();

    const { rows, runs, peak, active } = stats[name];
    assert.deepEqual(
      healthy.filter((tenantId) => !worker.synced(rows.get(tenantId))),
      [],
    );
    assert.deepEqual([...active], [stalled]);
    assert.equal(peak, worker.limit);
    assert(pool.peak <= worker.limit, `${pool.peak} connections`);
    assert.deepEqual(runs.toSorted(), tenants);
    assert.equal(finished, false);
    await services[name].drain();
    assert.equal(
      runs.length,
      tenants.length,
      "a tick started while the last one was still running",
    );

    requests.get(`${name}:${stalled}`).fail();
    await drain;
    worker.unsettled(rows.get(stalled));
    assert.equal(pool.open, 0);
  });

  test(`${name}: a throwing tenant is logged without its identity and the other 24 finish`, async (t) => {
    const { services, stats, logs, drainHealthy } = harness(t, [name], {
      rejects: stalled,
    });
    const drain = services[name].drain();
    await drainHealthy();
    await drain;
    const { rows, runs } = stats[name];
    assert.deepEqual(
      healthy.filter((tenantId) => !worker.synced(rows.get(tenantId))),
      [],
    );
    assert.deepEqual(runs.toSorted(), tenants);
    assert.equal(logs.length, 1);
    const { timestamp, ...entry } = JSON.parse(logs[0]);
    assert(timestamp);
    assert.deepEqual(entry, {
      level: "error",
      event: "native_projection.failed",
      projection: name,
      phase: "tenant",
    });
  });
}

test("membership and time zone sync together hold at most six connections", async (t) => {
  const names = ["membership", "time_zone"];
  const { services, requests, pool, drainHealthy } = harness(t, names);
  const drains = names.map((name) => services[name].drain());
  await settle();
  assert.equal(pool.open, 6);
  await drainHealthy();
  assert.equal(pool.peak, 6);
  for (const request of [...requests.values()]) request.fail();
  await Promise.all(drains);
  assert.equal(pool.open, 0);
});

test("concurrency settings are clamped and fall back to their default", () => {
  for (const [raw, expected] of [
    [undefined, 4],
    ["", 4],
    [" ", 4],
    ["many", 4],
    ["2.5", 4],
    ["Infinity", 4],
    ["-3", 1],
    ["0", 1],
    ["1", 1],
    ["8", 8],
    ["99", 8],
  ])
    assert.equal(clampConcurrency(raw, 4, 8), expected, String(raw));
});

test("runBounded keeps order, runs at least one slot and isolates synchronous throws", async () => {
  for (const concurrency of [0, -1, Number.NaN, 1]) {
    const seen = [];
    let active = 0;
    await runBounded([1, 2, 3], concurrency, async (item) => {
      assert.equal(++active, 1);
      await null;
      active--;
      seen.push(item);
    });
    assert.deepEqual(seen, [1, 2, 3]);
  }
  const failed = [];
  const done = [];
  await runBounded(
    ["a", "b", "a", "c"],
    Number.POSITIVE_INFINITY,
    (item) => {
      if (item === "a") throw new Error("synthetic");
      done.push(item);
      return Promise.resolve();
    },
    {
      key: (item) => item,
      onError: (error, item) => failed.push([error.message, item]),
    },
  );
  assert.deepEqual(failed, [["synthetic", "a"]]);
  assert.deepEqual(done, ["b", "c"]);
  await runBounded([], 4, () => assert.fail("nothing to run"));
});
