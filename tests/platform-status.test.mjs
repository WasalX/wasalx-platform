import assert from "node:assert/strict";
import test from "node:test";
import {
  isStatusNoticeActive,
  parsePublicStatus,
} from "../packages/core/src/platform-status.ts";

test("status notice scheduling clears at the earliest end or auto-clear instant", () => {
  const notice = {
    startsAt: "2026-01-01T00:00:00Z",
    endsAt: "2026-01-03T00:00:00Z",
    autoClearAt: "2026-01-02T00:00:00Z",
  };
  assert.equal(
    isStatusNoticeActive(notice, new Date("2026-01-01T23:59:59Z")),
    true,
  );
  assert.equal(
    isStatusNoticeActive(notice, new Date("2026-01-02T00:00:00Z")),
    false,
  );
});

test("public status validation rejects a scalar response", () => {
  assert.throws(() => parsePublicStatus(null), /invalid/i);
  const value = parsePublicStatus({
    components: [],
    incidents: [],
    maintenance: [],
    notices: [],
  });
  assert.deepEqual(value.notices, []);
});

import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";
import { kinds, readSnapshot, statusPath, statusWrite } from "../app/platform/status-editor.ts";
import { permissionsForPlatformRoles, platformRoles } from "../packages/core/src/platform-permissions.ts";

const id = "11000000-0000-4000-8000-000000000001", tenant = "12000000-0000-4000-8000-000000000002";
const empty = { components: [], incidents: [], maintenance: [], notices: [] };
const fresh = { id, fields: {}, ack: false };
const message = { titleEn: "Delivery", titleAr: "التوصيل", bodyEn: "In progress", bodyAr: "قيد التنفيذ" };

function write(kind, values, draft = fresh) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.set(key, value);
  return statusWrite(kind, draft, form);
}

test("only platform owners have the settings permission used to publish", () => {
  assert.deepEqual(platformRoles.filter(role => permissionsForPlatformRoles([role]).includes("settings:manage")), ["platform_owner"]);
});

test("operator snapshot locks audience, preserves UTC and never downgrades an update to create", () => {
  const row = { id, version: 5, scope: "TENANT", tenant_id: tenant, acknowledgement_required: true,
    title_en: "Delivery", title_ar: "التوصيل", body_en: "In progress", body_ar: "قيد التنفيذ",
    starts_at: "2027-02-01T02:15:20+03:00", ends_at: null, auto_clear_at: "2027-02-03T00:00:00Z" };
  const read = overrides => readSnapshot({ ...empty, notices: [{ ...row, ...overrides }] }).notice[0];
  for (const changes of [{ version: 0 }, { version: undefined }, { scope: "GLOBAL" }, { tenant_id: null }, { id: "../" }, { id: id.replace("4000", "0000") }])
    assert.throws(() => read(changes));
  const draft = read({});
  assert.equal(statusPath("notice", draft), `status/notice/${id}?expectedVersion=5`);
  for (const kind of kinds) for (const record of [fresh, draft]) {
    const [path, query] = statusPath(kind, record).split("?");
    assert.ok(allowedPlatformProxyRoute("POST", path));
    assert.equal(query, record === fresh ? undefined : "expectedVersion=5");
  }
  assert.equal(draft.ack, true);
  assert.equal(draft.fields.recipient, "#00000002");
  assert.deepEqual(write("notice", { ...draft.fields, scope: "GLOBAL", tenantId: id, acknowledgementRequired: "on" }, draft),
    { errors: {}, body: { ...message, scope: "TENANT", tenantId: tenant, startsAt: "2027-01-31T23:15:20.000Z",
      endsAt: null, autoClearAt: "2027-02-03T00:00:00.000Z", acknowledgementRequired: true } });
  const create = { ...draft.fields, scope: "GLOBAL" };
  assert.equal(statusPath("notice", fresh), `status/notice/${id}`);
  assert.equal(write("notice", create).body.tenantId, null);
  assert.equal(write("notice", { ...create, scope: "TENANT", tenantId: "" }).errors.tenantId, "required");
  assert.equal(write("notice", { ...create, autoClearAt: "2027-01-20T00:00" }).errors.autoClearAt, "before");
});

test("status changes enforce key, length, incident resolution and maintenance constraints", () => {
  const component = { key: "api", state: "DEGRADED", nameEn: "API", nameAr: "الواجهة", descriptionEn: "Messaging", descriptionAr: "المراسلة", position: "0" };
  assert.deepEqual(write("component", component), { errors: {}, body: { ...component, position: 0 } });
  assert.deepEqual(write("component", { ...component, nameAr: "س".repeat(121), key: "0", position: "1000" }).errors,
    {nameAr: "long", key: "keyFormat", position: "range"});
  const incident = { ...message, state: "RESOLVED", startedAt: "2027-02-01T12:00", componentKey: "api" };
  assert.equal(write("incident", incident).errors.resolvedAt, "date");
  assert.equal(write("incident", { ...incident, state: "MONITORING", resolvedAt: incident.startedAt }).body.resolvedAt, null);
  const window = { ...message, timeZone: "Asia/Riyadh", startsAt: incident.startedAt, endsAt: "2027-02-01T13:00" };
  assert.deepEqual(write("maintenance", window), { errors: {}, body: { ...window, startsAt: "2027-02-01T12:00:00.000Z", endsAt: "2027-02-01T13:00:00.000Z" } });
  assert.deepEqual(write("maintenance", { ...window, endsAt: window.startsAt, timeZone: "+03:00" }).errors, { endsAt: "after", timeZone: "required" });
});
