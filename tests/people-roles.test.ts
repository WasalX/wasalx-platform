import assert from "node:assert/strict";
import test from "node:test";
import {
  capabilityLevel,
  ROLE_CAPABILITIES,
} from "../app/people/role-capabilities.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import { can, tenantRoles } from "../lib/tenant-permissions.ts";

test("What each role can do says exactly what the permission check allows", () => {
  for (const role of tenantRoles)
    for (const capability of ROLE_CAPABILITIES) {
      const level = capabilityLevel(role, capability);
      const label = `${role} ${capability.id}`;
      assert.equal(
        level === "full",
        capability.act.every((permission) => can(role, permission)),
        label,
      );
      if (level === "view")
        assert.ok(
          capability.see.every((permission) => can(role, permission)),
          label,
        );
      if (level === "none")
        assert.ok(
          !capability.see.every((permission) => can(role, permission)),
          label,
        );
    }
  const of = (role: (typeof tenantRoles)[number], id: string) =>
    capabilityLevel(
      role,
      ROLE_CAPABILITIES.find((capability) => capability.id === id)!,
    );
  assert.equal(of("tenant_owner", "support"), "full");
  assert.notEqual(of("tenant_admin", "support"), "full");
  assert.equal(of("tenant_admin", "people"), "full");
  assert.equal(of("supervisor", "people"), "view");
  assert.equal(of("agent", "people"), "none");
});

test("every capability has English and Arabic wording", () => {
  for (const { id } of ROLE_CAPABILITIES) {
    const key = `people.roles.can.${id}` as keyof typeof englishMessages;
    assert.ok(englishMessages[key], key);
    assert.ok(arabicMessages[key], key);
    assert.notEqual(englishMessages[key], arabicMessages[key], key);
  }
});
