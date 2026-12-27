import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  capabilityLevel,
  ROLE_CAPABILITIES,
} from "../app/people/role-capabilities.ts";
import { arabicMessages, englishMessages } from "../lib/i18n/messages/index.ts";
import { permissionsByArea } from "../app/people/permission-areas.ts";
import {
  can,
  tenantPermissions,
  tenantRoles,
} from "../lib/tenant-permissions.ts";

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

test("the Roles page lists every permission once, named in English and Arabic", () => {
  const areas = permissionsByArea();
  assert.deepEqual(
    areas.flatMap(({ permissions }) => permissions).sort(),
    [...tenantPermissions].sort(),
    "a permission without an area would be missing from the page",
  );
  const keys = [
    ...areas.map(({ area }) => `people.roles.area.${area}`),
    ...tenantPermissions.map((permission) => `people.roles.may.${permission}`),
  ] as (keyof typeof englishMessages)[];
  for (const messages of [englishMessages, arabicMessages]) {
    const names = keys.map((key) => messages[key]);
    for (const [index, name] of names.entries())
      assert.ok(name?.trim(), `${keys[index]} needs a name people understand`);
    const permissionNames = names.slice(areas.length);
    assert.equal(
      new Set(permissionNames).size,
      permissionNames.length,
      "each name is its own",
    );
  }
  for (const key of keys)
    assert.notEqual(englishMessages[key], arabicMessages[key], key);
});

test("the Roles page takes its answers from the server's own permission list", async () => {
  const [page, client] = await Promise.all(
    ["../app/people/RolesTable.tsx", "../lib/tenant-permissions.ts"].map(
      (path) => readFile(new URL(path, import.meta.url), "utf8"),
    ),
  );
  assert.match(page!, /<Allowed yes=\{can\(role, permission\)\} \/>/u);
  assert.match(page!, /from "\.\.\/\.\.\/lib\/tenant-permissions\.ts"/u);
  assert.match(
    client!,
    /from "\.\.\/packages\/core\/src\/tenant-permissions\.ts"/u,
  );
});
