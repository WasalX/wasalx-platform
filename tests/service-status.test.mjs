import assert from "node:assert/strict";
import test from "node:test";
import * as status from "../lib/service-status.ts";

const at = "2026-12-25T07:00:00.000Z";
const later = "2026-12-25T07:00:10.000Z";
const now = new Date(at);
const record = { id: "10000000-0000-4000-8000-000000000001", version: 1 };
const text = { en: "Synthetic update", ar: "تحديث تجريبي" };
const update = { ...record, title: text, body: text };
const component = {
  ...record,
  key: "chat",
  name: text,
  description: text,
  state: "OPERATIONAL",
  position: 0,
  updatedAt: "2026-12-25T10:00:00.000000+03:00",
};
const incident = {
  ...update,
  componentKey: null,
  state: "INVESTIGATING",
  startedAt: at,
  resolvedAt: null,
  updatedAt: at,
};
const maintenance = {
  ...update,
  startsAt: at,
  endsAt: later,
  timeZone: "Asia/Riyadh",
  updatedAt: at,
};
const notice = {
  ...update,
  startsAt: at,
  endsAt: null,
  autoClearAt: later,
  scope: "GLOBAL",
  tenantId: null,
  acknowledgedAt: null,
  acknowledgementRequired: true,
};
const healthy = {
  workspace: "operational",
  messaging: "operational",
  components: [],
  incidents: [],
  maintenance: [],
  notices: [],
};
const check = (overrides, signIn = true, time = now) =>
  status.checkServiceStatus(
    {
      controlApi: async () => ({ ...healthy, ...overrides }),
      signIn: async () => signIn,
    },
    time,
  );

test("published outages override healthy checks without changing probe badges", async () => {
  const result = await check({
    components: [{ ...component, state: "OUTAGE" }],
    incidents: [{ ...incident, componentKey: component.key }],
  });
  assert.equal(result.overall, "outage");
  assert.deepEqual(result.services, {
    workspace: "operational",
    messaging: "operational",
    signIn: "operational",
  });
  assert.equal(
    (await check({ components: [component] })).overall,
    "operational",
  );
});

test("incident phases and maintenance degrade status without masking worse probes", async () => {
  for (const state of ["INVESTIGATING", "IDENTIFIED", "MONITORING"]) {
    const active = { incidents: [{ ...incident, state }] };
    assert.equal((await check(active)).overall, "degraded");
    assert.equal((await check(active, false)).overall, "outage");
  }
  for (const state of ["DEGRADED", "MAINTENANCE"]) {
    const active = { components: [{ ...component, state }] };
    assert.equal((await check(active)).overall, "degraded");
    assert.equal(
      (await check({ ...active, workspace: "outage" })).overall,
      "outage",
    );
  }
  assert.equal(
    (await check({ maintenance: [maintenance] })).overall,
    "degraded",
  );
  assert.equal(
    (await check({ maintenance: [maintenance], messaging: "outage" })).overall,
    "outage",
  );
  assert.equal(
    (await check({ messaging: "unknown", incidents: [incident] })).overall,
    "degraded",
  );
  assert.equal(
    (await check({ messaging: "unknown", components: [component] })).overall,
    "unknown",
  );
});

test("resolved and future incidents, future maintenance and notices leave healthy checks alone", async () => {
  const future = {
    ...maintenance,
    startsAt: later,
    endsAt: "2026-12-25T07:01:00Z",
  };
  const result = await check({
    incidents: [
      { ...incident, startedAt: later },
      { ...incident, state: "RESOLVED", resolvedAt: at },
    ],
    maintenance: [future],
    notices: [notice],
    messaging: "unused",
  });
  assert.equal(result.overall, "operational");
  assert.equal(result.services.messaging, undefined);
  assert.deepEqual(result.incidents, []);
  assert.deepEqual(result.maintenance, [future]);
  assert.deepEqual(result.notices, [notice]);
});

test("cached checks share work, respect exact window and auto-clear boundaries, and refresh after recovery", async () => {
  const start = Date.parse(at);
  let time = start - 1;
  let calls = 0;
  const read = status.createServiceStatusReader(
    {
      controlApi: async () => {
        calls++;
        return Response.json({
          ...healthy,
          maintenance: [maintenance],
          notices: [notice],
          components: [
            { ...component, state: calls === 2 ? "OUTAGE" : "OPERATIONAL" },
          ],
        });
      },
      signIn: async () => true,
    },
    () => time,
  );
  const [before, concurrent] = await Promise.all([read(), read()]);
  assert.deepEqual(concurrent, before);
  assert.equal(before.overall, "operational");
  assert.deepEqual(before.notices, []);
  time = start;
  const active = await read();
  assert.equal(active.checkedAt, before.checkedAt);
  assert.equal(active.overall, "degraded");
  assert.deepEqual(active.notices, [notice]);
  time = Date.parse(later);
  const ended = await read();
  assert.equal(ended.overall, "operational");
  assert.deepEqual(ended.maintenance, []);
  assert.deepEqual(ended.notices, []);
  assert.equal(calls, 1);
  time = start + 29_999;
  assert.equal((await read()).overall, "outage");
  time += 30_000;
  assert.equal((await read()).overall, "operational");
  assert.equal(calls, 3);
});

test("invalid public data fails closed with no private records or exception details", async () => {
  for (const overrides of [
    { incidents: null },
    { components: [null] },
    { components: [{ ...component, state: "invented" }] },
    { components: [{ ...component, name: { en: "private" } }] },
    { incidents: [{ ...incident, startedAt: "2026-02-30T00:00:00Z" }] },
    { incidents: [{ ...incident, state: "RESOLVED" }] },
    { incidents: [{ ...incident, resolvedAt: at }] },
    { maintenance: [{ ...maintenance, endsAt: at }] },
    { maintenance: [{ ...maintenance, timeZone: "Invalid/Zone" }] },
    { notices: [{ ...notice, scope: "TENANT", tenantId: record.id }] },
    { notices: [{ ...notice, tenantId: record.id }] },
    { notices: [{ ...notice, acknowledgedAt: at }] },
    { notices: [{ ...notice, autoClearAt: "tomorrow" }] },
    { notices: [{ ...notice, body: { ...text, en: "x".repeat(2001) } }] },
  ]) {
    await assert.rejects(
      status.readPublicStatusPayload(
        Response.json({ ...healthy, ...overrides }),
      ),
      { message: "Status response is invalid" },
    );
    const result = await check(overrides);
    assert.equal(result.overall, "outage");
    assert.deepEqual(result.notices, []);
    assert.deepEqual(result.components, []);
    assert.deepEqual(result.incidents, []);
    assert.deepEqual(result.maintenance, []);
  }
  await assert.rejects(
    status.readPublicStatusPayload(
      Response.json({ workspace: "operational", messaging: "operational" }),
    ),
    /invalid/,
  );
});

test("metadata is removed from the response, including nested translations", async () => {
  const payload = await status.readPublicStatusPayload(
    Response.json({
      ...healthy,
      updatedBy: "private",
      components: [
        {
          ...component,
          operator: "private",
          name: { ...text, other: "private" },
        },
      ],
      notices: [{ ...notice, requestId: "private" }],
    }),
  );
  assert.deepEqual(payload, {
    ...healthy,
    components: [component],
    notices: [notice],
  });
});
