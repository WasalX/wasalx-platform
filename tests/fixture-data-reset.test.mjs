import assert from "node:assert/strict";
import test from "node:test";
import * as fixtureData from "../lib/fixture-data.ts";
import { POST as resetRoute } from "../app/api/fixture/reset/route.ts";

test("resetFixtureData restores mutated connections, privacy requests, group business hours, and grants", async () => {
  const originalBackend = process.env.PORTAL_DATA_BACKEND;
  const originalRole = process.env.PORTAL_FIXTURE_ROLE;
  process.env.PORTAL_DATA_BACKEND = "fixture";
  process.env.PORTAL_FIXTURE_ROLE = "tenant_owner";
  try {
    fixtureData.resetFixtureData();
    const initialDashboard = await fixtureData.getDashboardData();
    const initialPrivacy = await fixtureData.getPrivacyRequests();
    const initialGroup = await fixtureData.getGroupConfiguration("grp_riyadh");
    const initialWorkspace =
      await fixtureData.getGroupWorkspaceGroup("grp_riyadh");

    assert.equal(initialDashboard.connections.length, 2);
    assert.equal(initialPrivacy.length, 3);
    assert.equal(initialGroup.business_hours_mode, "ALWAYS");
    assert.equal(initialGroup.business_hours_calendar_id, null);
    assert.equal(initialWorkspace.grants.length, 0);

    await fixtureData.createConnection(
      { provider: "WAHA", name: "Dispatch overflow", engine: "GOWS" },
      "Maya Al-Salem",
    );
    await fixtureData.createPrivacyRequest(
      {
        requestType: "EXPORT",
        scopeType: "REFERENCE",
        scopeValue: "ABC1234567",
      },
      "fixture-reset-privacy-key-1",
      "Maya Al-Salem",
    );
    await fixtureData.saveGroupConfiguration(
      "grp_riyadh",
      {
        displayName: "Riyadh · Mutated",
        ruleSetId: "rule_digits",
        zammadGroupId: "Riyadh Operations",
        state: "ACTIVE",
        businessHoursMode: "ZAMMAD_CALENDAR",
        businessHoursCalendarId: "cal_ny",
      },
      "Maya Al-Salem",
    );
    await fixtureData.grantGroupWorkspaceAccess(
      "grp_riyadh",
      {
        subjectType: "USER",
        subjectExternalId: "32000000-0000-4000-8000-000000000005",
      },
      "Maya Al-Salem",
    );

    assert.equal((await fixtureData.getDashboardData()).connections.length, 3);
    assert.equal((await fixtureData.getPrivacyRequests()).length, 4);
    const mutatedGroup = await fixtureData.getGroupConfiguration("grp_riyadh");
    assert.equal(mutatedGroup.business_hours_mode, "ZAMMAD_CALENDAR");
    assert.equal(mutatedGroup.business_hours_calendar_id, "cal_ny");
    assert.equal(
      (await fixtureData.getGroupWorkspaceGroup("grp_riyadh")).grants.length,
      1,
    );

    fixtureData.resetFixtureData();

    const restoredDashboard = await fixtureData.getDashboardData();
    const restoredPrivacy = await fixtureData.getPrivacyRequests();
    const restoredGroup = await fixtureData.getGroupConfiguration("grp_riyadh");
    const restoredWorkspace =
      await fixtureData.getGroupWorkspaceGroup("grp_riyadh");

    assert.equal(restoredDashboard.connections.length, 2);
    assert.equal(restoredDashboard.audit.length, initialDashboard.audit.length);
    assert.equal(restoredPrivacy.length, 3);
    assert.equal(restoredGroup.business_hours_mode, "ALWAYS");
    assert.equal(restoredGroup.business_hours_calendar_id, null);
    assert.equal(restoredGroup.display_name, initialGroup.display_name);
    assert.equal(restoredWorkspace.grants.length, 0);

    // Repeat mutation + reset to prove the initial snapshot is never mutated by reference.
    await fixtureData.createConnection(
      { provider: "WAHA", name: "Second mutation", engine: "GOWS" },
      "Maya Al-Salem",
    );
    assert.equal((await fixtureData.getDashboardData()).connections.length, 3);
    fixtureData.resetFixtureData();
    assert.equal((await fixtureData.getDashboardData()).connections.length, 2);
  } finally {
    if (originalBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = originalBackend;
    if (originalRole === undefined) delete process.env.PORTAL_FIXTURE_ROLE;
    else process.env.PORTAL_FIXTURE_ROLE = originalRole;
  }
});

test("POST /api/fixture/reset fails closed outside fixture backend and resets inside fixture backend", async () => {
  const originalBackend = process.env.PORTAL_DATA_BACKEND;
  const originalRole = process.env.PORTAL_FIXTURE_ROLE;
  try {
    for (const backend of [undefined, "d1", "control-plane"]) {
      if (backend === undefined) delete process.env.PORTAL_DATA_BACKEND;
      else process.env.PORTAL_DATA_BACKEND = backend;
      const response = await resetRoute();
      assert.equal(
        response.status,
        404,
        `expected 404 for backend=${String(backend)}`,
      );
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await response.json(), { error: "Not found" });
    }

    process.env.PORTAL_DATA_BACKEND = "fixture";
    process.env.PORTAL_FIXTURE_ROLE = "tenant_owner";
    await fixtureData.createConnection(
      { provider: "WAHA", name: "Route reset check", engine: "GOWS" },
      "Maya Al-Salem",
    );
    assert.equal((await fixtureData.getDashboardData()).connections.length, 3);

    const response = await resetRoute();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await response.json(), { reset: true });
    assert.equal((await fixtureData.getDashboardData()).connections.length, 2);
  } finally {
    if (originalBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = originalBackend;
    if (originalRole === undefined) delete process.env.PORTAL_FIXTURE_ROLE;
    else process.env.PORTAL_FIXTURE_ROLE = originalRole;
  }
});

test("the bulk group scenario is fixture-only and isolated to one reset", async () => {
  const originalBackend = process.env.PORTAL_DATA_BACKEND;
  const request = new Request(
    "https://portal.invalid/api/fixture/reset?scenario=group-bulk",
    { method: "POST" },
  );
  try {
    process.env.PORTAL_DATA_BACKEND = "control-plane";
    assert.equal((await resetRoute(request)).status, 404);
    process.env.PORTAL_DATA_BACKEND = "fixture";
    await resetRoute();
    const baseline = (await fixtureData.getDashboardData()).groups;
    assert.equal((await resetRoute(request)).status, 200);
    const seeded = (await fixtureData.getDashboardData()).groups;
    assert.equal(seeded.length, baseline.length + 101);
    for (const field of ["id", "external_group_id"]) {
      assert.equal(
        new Set(seeded.map((row) => row[field])).size,
        seeded.length,
      );
    }
    const invalid = new Request(
      "https://portal.invalid/api/fixture/reset?scenario=unknown",
      { method: "POST" },
    );
    assert.equal((await resetRoute(invalid)).status, 400);
    assert.deepEqual((await fixtureData.getDashboardData()).groups, seeded);
    await resetRoute();
    assert.deepEqual((await fixtureData.getDashboardData()).groups, baseline);
  } finally {
    fixtureData.resetFixtureData();
    if (originalBackend === undefined) delete process.env.PORTAL_DATA_BACKEND;
    else process.env.PORTAL_DATA_BACKEND = originalBackend;
  }
});
