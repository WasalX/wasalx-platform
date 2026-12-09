import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PortalWorkspaceController } from "../services/control-api/dist/portal-workspace.controller.js";
import { tenantRoles } from "../packages/core/dist/tenant-permissions.js";
import { getMessages } from "../lib/i18n/messages/index.ts";

// Issue 1490: "Assigned to me" and "Unassigned" Inbox views are filtered on the server.
const tenantId = "14900000-0000-4000-8000-000000000001";
const userId = "14900000-0000-4000-8000-000000000003";
const instanceId = "14900000-0000-4000-8000-000000000002";
const principal = {
  tenantId,
  userId,
  email: "agent@example.invalid",
  subject: "staff-subject",
  authenticatedAt: Math.floor(Date.now() / 1000),
  authenticationMethods: ["mfa"],
};
const actor = {
  instance_id: instanceId,
  native_user_id: "12",
  revision: 4,
  base_url: "https://case.example.test",
  service_secret_reference: "synthetic-secret",
  privacy_secret_reference: "synthetic-privacy",
};
const allowed = new Set([
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
]);

function controller(t) {
  const instance = new PortalWorkspaceController(
    {
      rows: async (tenant) => {
        assert.equal(tenant, tenantId);
        return [actor];
      },
      withTenant: async () => assert.fail("a list read takes no tenant write"),
    },
    {
      resolveCredentials: async () => ({
        apiToken: "synthetic-token",
        jwtSecret: "synthetic-signing-secret",
      }),
      resolvePrivacyToken: async () => "synthetic-private-privacy-token",
    },
  );
  const previous = {
    issuer: process.env.OIDC_ISSUER,
    audience: process.env.OIDC_AUDIENCE,
  };
  process.env.OIDC_ISSUER = "https://identity.example.test";
  process.env.OIDC_AUDIENCE = "wasalx-api";
  t.after(() => {
    for (const [key, value] of [
      ["OIDC_ISSUER", previous.issuer],
      ["OIDC_AUDIENCE", previous.audience],
    ]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return instance;
}

test("every tenant role is listed in the assignment view decision", () => {
  assert.deepEqual(
    [...tenantRoles].sort(),
    [...allowed, "auditor"].sort(),
    "a new role must be decided for the Inbox assignment views",
  );
});

for (const role of tenantRoles) {
  test(`${role} ${allowed.has(role) ? "reads" : "is denied"} the Assigned to me and Unassigned views on the server`, async (t) => {
    const instance = controller(t);
    const sent = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      const envelope = JSON.parse(options.body);
      sent.push(envelope.input);
      assert.equal(envelope.operation, "LIST");
      assert.equal(envelope.actor.native_user_id, actor.native_user_id);
      return Response.json({ items: [], next_cursor: null });
    });
    for (const assignee of ["me", "none"]) {
      const input = { limit: 50, state: "open", assignee };
      const run = () =>
        instance.execute(
          { principal: { ...principal, role }, id: "request-1490" },
          { operation: "LIST", input },
        );
      if (allowed.has(role)) {
        assert.deepEqual(await run(), { items: [], next_cursor: null });
      } else {
        await assert.rejects(
          run,
          (error) =>
            error.getStatus() === 403 &&
            error.message === "Workspace access is unavailable",
        );
      }
    }
    assert.deepEqual(
      sent,
      allowed.has(role)
        ? [
            { limit: 50, state: "open", assignee: "me" },
            { limit: 50, state: "open", assignee: "none" },
          ]
        : [],
    );
  });
}

test("unknown assignment views fail closed before delegation", async (t) => {
  const instance = controller(t);
  const native = t.mock.method(globalThis, "fetch", async () =>
    assert.fail("an unknown view reached the help desk"),
  );
  for (const assignee of [
    "anyone",
    "ME",
    "",
    "1",
    1,
    null,
    ["me"],
    { id: "me" },
  ]) {
    await assert.rejects(
      () =>
        instance.execute(
          { principal: { ...principal, role: "supervisor" } },
          { operation: "LIST", input: { limit: 50, assignee } },
        ),
      (error) =>
        error.getStatus() === 400 &&
        error.message === "Invalid workspace request",
    );
  }
  assert.equal(native.mock.callCount(), 0);
});

test("the Inbox maps each view to one server filter and labels it in English and Arabic", async () => {
  const source = await readFile(
    new URL("../app/Inbox.tsx", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /const INBOX_FILTERS = \["open", "mine", "unassigned", "closed", "all"\] as const;/u,
  );
  assert.match(source, /mine: \{ state: "open", assignee: "me" \}/u);
  assert.match(source, /unassigned: \{ state: "open", assignee: "none" \}/u);
  assert.match(
    source,
    /<option value="mine">\{t\("inbox\.assignedToMe"\)\}<\/option>/u,
  );
  assert.match(
    source,
    /<option value="unassigned">\{t\("inbox\.unassigned"\)\}<\/option>/u,
  );
  assert.match(source, /\.\.\.INBOX_FILTER_INPUT\[filter\]/u);
  const en = getMessages("en");
  const ar = getMessages("ar");
  assert.equal(en["inbox.filter"], "View");
  assert.equal(en["inbox.assignedToMe"], "Assigned to me");
  assert.equal(ar["inbox.filter"], "العرض");
  assert.equal(ar["inbox.assignedToMe"], "المسندة إليّ");
  assert.equal(ar["inbox.unassigned"], "غير مسندة");
});
