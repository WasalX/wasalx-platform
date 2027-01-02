import assert from "node:assert/strict";
import test from "node:test";
import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";

const principal = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  userId: "20000000-0000-4000-8000-000000000002",
  subject: "workspace-owner",
  role: "tenant_owner",
};
const supplied = {
  planId: "other-plan",
  teamId: "other-team",
  mailboxId: "other-mailbox",
};
const request = {
  principal: { ...principal, ...supplied },
  query: { ...supplied, userId: "other-user" },
};
const stored = { accent_color: "#123456", default_theme: "SYSTEM" };
const branding = { accent_color: "#ABCDEF", default_theme: "DARK" };

function fixture(policy, settings = {}) {
  const reads = [];
  const controller = new TenantAdministrationController({
    rows: async (tenant, sql, params) => {
      reads.push({ tenant, params });
      return [{ ...stored, ...settings, policy }];
    },
  });
  return { controller, reads };
}

for (const method of ["workspace", "presentation"]) {
  test(`${method} resolves a single policy for the authenticated identity only`, async () => {
    const { controller, reads } = fixture(branding);
    await controller[method](request);
    assert.deepEqual(reads, [
      {
        tenant: principal.tenantId,
        params: [
          "workspace.settings",
          principal.tenantId,
          principal.userId,
          principal.subject,
        ],
      },
    ]);
  });

  test(`${method} refuses a missing active member`, async () => {
    const { controller } = fixture(null);
    await assert.rejects(
      controller[method](request),
      (error) => error.getStatus() === 403,
    );
  });
}

test("settings keep editable defaults and security separate from effective branding", async () => {
  const security = {
    session_timeout_minutes: 30,
    support_access_requires_approval: true,
  };
  const { controller } = fixture(
    {
      ...branding,
      session_timeout_minutes: 1440,
      support_access_requires_approval: false,
    },
    security,
  );
  assert.deepEqual(await controller.workspace(request), {
    ...stored,
    ...security,
    presentation: branding,
  });
});

test("presentation only overlays valid color and theme, independently", async () => {
  for (const [policy, expected] of [
    [{}, stored],
    [branding, branding],
    [
      { ...branding, accent_color: "red" },
      { ...stored, default_theme: "DARK" },
    ],
    [
      { ...branding, default_theme: "invalid" },
      { ...stored, accent_color: "#ABCDEF" },
    ],
    [
      { contact_email: "other@example.invalid", mfa_required_roles: [] },
      stored,
    ],
  ]) {
    const { controller } = fixture(policy);
    assert.deepEqual(await controller.presentation(request), expected);
  }
});
