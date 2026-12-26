import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PortalWorkspaceController } from "../services/control-api/dist/portal-workspace.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const groupId = "41000000-0000-4000-8000-000000000001";
const token = "20000000-0000-4000-8000-00000000000a";
const principal = {
  tenantId,
  userId: "30000000-0000-4000-8000-000000000003",
  email: "agent@example.invalid",
  subject: "staff-subject",
  role: "agent",
  authenticatedAt: Math.floor(Date.now() / 1000),
  authenticationMethods: ["mfa"],
};
const actor = {
  instance_id: "11000000-0000-4000-8000-000000000001",
  native_user_id: "12",
  revision: 4,
  base_url: "https://case.example.test",
  service_secret_reference: "synthetic-secret",
};
const stored = {
  id: token,
  author: "Synthetic agent",
  text: "Ask the branch",
  created_at: "2026-12-01T09:05:00.000Z",
};

/** The control service with a help desk that answers `native`. */
function setup(t, native) {
  const writes = [];
  const forwarded = [];
  const query = async (sql, values) => {
    if (/^\s*INSERT/u.test(sql)) writes.push({ sql, values });
    if (/INSERT INTO group_notes/u.test(sql)) return { rows: [stored] };
    if (/FROM tenant_memberships/u.test(sql))
      return { rows: [{ name: "Synthetic agent" }] };
    return { rows: [{}], rowCount: 1 };
  };
  const instance = new PortalWorkspaceController(
    {
      rows: async (_tenant, sql) =>
        /FROM group_notes/u.test(sql) ? [stored] : [actor],
      withTenant: async (tenant, block) => {
        assert.equal(tenant, tenantId);
        return block({ query });
      },
    },
    {
      resolveCredentials: async () => ({
        apiToken: "synthetic-token",
        jwtSecret: "synthetic-signing-secret",
      }),
    },
  );
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const { operation, input } = JSON.parse(options.body);
    forwarded.push({ operation, input });
    return native();
  });
  const previous = [process.env.OIDC_ISSUER, process.env.OIDC_AUDIENCE];
  process.env.OIDC_ISSUER = "https://identity.example.test";
  process.env.OIDC_AUDIENCE = "wasalx-api";
  t.after(() => {
    for (const [index, key] of ["OIDC_ISSUER", "OIDC_AUDIENCE"].entries())
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
  });
  return {
    writes,
    forwarded,
    run: (operation, input, role = "agent") =>
      instance.execute(
        { id: "request-1", principal: { ...principal, role } },
        { operation, input },
      ),
  };
}
const note = {
  group_id: groupId,
  request_token: token,
  text: "Ask the branch",
};

test("a note never leaves the control service: the help desk only hears who opens the group", async (t) => {
  const { run, writes, forwarded } = setup(t, () =>
    Response.json({ allowed: true }),
  );
  assert.deepEqual(await run("GROUP_NOTE", note), { note: stored });
  assert.deepEqual(forwarded, [
    { operation: "GROUP_CHECK", input: { group_id: groupId } },
  ]);
  assert.deepEqual(
    writes.map(({ sql }) => /INSERT INTO (\w+)/u.exec(sql)[1]),
    ["group_notes", "audit_events"],
  );
  assert.doesNotMatch(JSON.stringify(writes[1]), /Ask the branch/u);
});

test("a note is refused without the right to reply or access to the group, before anything is saved", async (t) => {
  const { run, writes, forwarded } = setup(t, () =>
    Response.json(
      { code: "GROUP_ACCESS_DENIED", group_id: groupId },
      { status: 403 },
    ),
  );
  await assert.rejects(
    () => run("GROUP_NOTE", note, "auditor"),
    (error) => error.getStatus() === 403,
  );
  assert.deepEqual(forwarded, []);
  await assert.rejects(
    () => run("GROUP_NOTE", note),
    (error) =>
      error.getStatus() === 403 &&
      error.getResponse().code === "GROUP_ACCESS_DENIED",
  );
  await assert.rejects(
    () => run("GROUP_NOTE", { ...note, mentions: [] }),
    (error) => error.getStatus() === 400,
  );
  assert.deepEqual(writes, []);
});

test("notes come beside the messages of a page, which stay as the help desk sent them", async (t) => {
  const page = {
    items: [{ id: token, provider_timestamp: "2026-12-01T09:00:00.000Z" }],
    next_cursor: token,
  };
  const { run } = setup(t, () => Response.json(page));
  assert.deepEqual(await run("GROUP_MESSAGES", { group_id: groupId }), {
    ...page,
    notes: [stored],
  });
  assert.deepEqual(await run("GROUP_TICKETS", { group_id: groupId }), page);
});

test("the code for notes cannot write a message or a delivery", () => {
  const source = readFileSync(
    new URL("../services/control-api/src/group-notes.ts", import.meta.url),
    "utf8",
  );
  assert.deepEqual(
    [...source.matchAll(/(?:INSERT INTO|UPDATE|DELETE FROM) (\w+)/gu)].map(
      (match) => match[1],
    ),
    ["group_notes"],
  );
  assert.doesNotMatch(source, /queueOutbound|TenantDrain/u);
});
