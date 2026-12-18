import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  parseProductRelease,
  RELEASE_LIMITS,
} from "../packages/core/src/product-release.ts";
import {
  tenantPermissions,
  tenantRoles,
  can,
} from "../lib/tenant-permissions.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { allowedPlatformProxyRoute } from "../lib/platform-proxy-routes.ts";
import { PlatformReleasesController } from "../services/control-api/dist/releases.controller.js";

const id = "7b000000-0000-4000-8000-000000000001";
const release = {
  number: "1.4.0",
  releasedOn: "2026-12-01",
  title: { en: " Title ", ar: "عنوان" },
  notes: [{ kind: "NEW", en: "Note", ar: "ملاحظة", extra: "dropped" }],
};

test("a release needs a version, a real date and both languages", () => {
  assert.deepEqual(parseProductRelease(release), {
    release: {
      ...release,
      title: { en: "Title", ar: "عنوان" },
      notes: [{ kind: "NEW", en: "Note", ar: "ملاحظة" }],
    },
  });
  for (const [change, problem] of [
    [{ number: "v1.4.0" }, "number"],
    [{ number: "1.4" }, "number"],
    [{ number: "1.04.0" }, "number"],
    [{ releasedOn: "2026-02-30" }, "date"],
    [{ title: { en: "Title", ar: " " } }, "title"],
    [
      { title: { en: "x".repeat(RELEASE_LIMITS.title + 1), ar: "عنوان" } },
      "title",
    ],
    [{ notes: [] }, "notes"],
    [{ notes: [{ kind: "OTHER", en: "Note", ar: "ملاحظة" }] }, "notes"],
    [{ notes: [{ kind: "NEW", en: "Note" }] }, "notes"],
    [
      { notes: Array(RELEASE_LIMITS.notes + 1).fill(release.notes[0]) },
      "notes",
    ],
  ])
    assert.deepEqual(
      parseProductRelease({ ...release, ...change }),
      { problem },
      JSON.stringify(change).slice(0, 80),
    );
  assert.deepEqual(parseProductRelease(null), { problem: "number" });
});

test("everyone in a workspace may read release notes", () => {
  assert.ok(tenantPermissions.includes("release:read"));
  for (const role of tenantRoles) assert.ok(can(role, "release:read"), role);
});

test("the operator API checks its input before it writes", () => {
  const calls = [];
  const controller = new PlatformReleasesController({
    saveRelease: (...values) => calls.push(["save", ...values]),
    setReleaseState: (...values) => calls.push(["state", ...values]),
    deleteRelease: (...values) => calls.push(["delete", ...values]),
  });
  const request = {
    id: "request-1",
    platformOperator: { subject: "synthetic-operator" },
  };
  for (const attempt of [
    () =>
      controller.save(request, "not-an-id", {
        ...release,
        expectedVersion: null,
      }),
    () => controller.save(request, id, release),
    () =>
      controller.save(request, id, {
        ...release,
        number: "1",
        expectedVersion: null,
      }),
    () => controller.publish(request, id, {}),
    () => controller.withdraw(request, id, { expectedVersion: 0 }),
    () => controller.remove(request, id, null),
  ])
    assert.throws(attempt, { status: 400 });
  assert.deepEqual(calls, []);
  controller.save(request, id, { ...release, expectedVersion: null });
  controller.publish(request, id, { expectedVersion: 1 });
  controller.withdraw(request, id, { expectedVersion: 2 });
  controller.remove(request, id, { expectedVersion: 3 });
  assert.deepEqual(
    calls.map(([name, , version, state]) => [
      name,
      version,
      name === "state" ? state : null,
    ]),
    [
      ["save", null, null],
      ["state", 1, "PUBLISHED"],
      ["state", 2, "DRAFT"],
      ["delete", 3, null],
    ],
  );
});

test("the console proxy passes only the release routes that exist", () => {
  for (const [method, path] of [
    ["GET", "releases"],
    ["GET", "releases/workspaces"],
    ["PUT", `releases/${id}`],
    ["POST", `releases/${id}/publish`],
    ["POST", `releases/${id}/withdraw`],
    ["POST", `releases/${id}/delete`],
  ])
    assert.ok(allowedPlatformProxyRoute(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ["DELETE", `releases/${id}`],
    ["POST", "releases"],
    ["PUT", "releases/other"],
  ])
    assert.ok(!allowedPlatformProxyRoute(method, path), `${method} ${path}`);
});

test("the operator audit log names every release event", async () => {
  const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
  const [migration, page] = await Promise.all([
    read("../services/control-api/migrations/0244_product_releases.sql"),
    read("../app/platform/PlatformAudit.tsx"),
  ]);
  const recorded = new Set(migration.match(/(?<=')release\.[a-z_]+(?=')/gu));
  assert.equal(recorded.size, 5);
  const named = page.match(/NAMED_ACTIONS = new Set\(\[(.*?)\]\)/su)[1];
  for (const action of recorded) {
    assert.ok(named.includes(`"${action}"`), action);
    for (const locale of ["en", "ar"])
      assert.ok(getMessages(locale)[`operatorAudit.action.${action}`], action);
  }
});
