import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import test from "node:test";
import {
  WORKSPACE_LOGO_SIZE,
  workspaceLogoValid,
} from "../packages/core/src/workspace-logo.ts";
import { HelpDeskTimeZoneService } from "../services/control-api/dist/help-desk-time-zone.service.js";
import { WorkspaceLogoController } from "../services/control-api/dist/workspace-logo.controller.js";

const TENANT = "10000000-0000-4000-8000-000000000001";
const INSTANCE = "20000000-0000-4000-8000-000000000002";
const request = (role) => ({
  id: "request",
  principal: {
    tenantId: TENANT,
    userId: "30000000-0000-4000-8000-000000000003",
    subject: "owner",
    displayName: "Owner",
    role,
  },
});

function logo(size = WORKSPACE_LOGO_SIZE) {
  const header = Buffer.alloc(25);
  header.writeUInt32BE(13, 0);
  header.write("IHDR", 4);
  header.writeUInt32BE(size, 8);
  header.writeUInt32BE(size, 12);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    header,
    Buffer.from([0, 0, 0, 0]),
    Buffer.from("IEND"),
    Buffer.from([0xae, 0x42, 0x60, 0x82]),
  ]);
}

test("a logo is only the small square PNG the portal makes", () => {
  assert.equal(workspaceLogoValid(logo()), true);
  assert.equal(workspaceLogoValid(logo(4000)), false);
  assert.equal(
    workspaceLogoValid(Buffer.from("<svg onload='alert(1)'/>".padEnd(60))),
    false,
  );
  assert.equal(
    workspaceLogoValid(Buffer.concat([logo(), Buffer.from("trailing data")])),
    false,
  );
  assert.equal(
    workspaceLogoValid(
      Buffer.concat([
        logo().subarray(0, 33),
        Buffer.alloc(200_000),
        logo().subarray(33),
      ]),
    ),
    false,
  );
});

test("only an owner changes the logo, and each change is recorded once", async () => {
  let saved = null;
  const audits = [];
  const database = {
    withTenant: async (tenantId, operation) => {
      assert.equal(tenantId, TENANT);
      return operation({
        query: async (sql, values) => {
          if (sql.includes("audit_events")) audits.push(values);
          else if (sql.startsWith("SELECT"))
            return { rows: saved ? [{ sha256: saved }] : [] };
          else if (sql.startsWith("DELETE")) saved = null;
          else saved = values[2];
          return { rows: [] };
        },
      });
    },
  };
  const controller = new WorkspaceLogoController(database);
  const image = logo().toString("base64");
  const sha256 = createHash("sha256").update(logo()).digest("hex");
  await assert.rejects(controller.save(request("tenant_admin"), { image }), {
    status: 403,
  });
  await assert.rejects(controller.remove(request("tenant_admin")), {
    status: 403,
  });
  for (const bad of [
    undefined,
    7,
    "",
    "not base64!",
    Buffer.from("GIF89a").toString("base64"),
    "A".repeat(400_000),
  ])
    await assert.rejects(
      controller.save(request("tenant_owner"), { image: bad }),
      { status: 400 },
    );
  assert.equal(audits.length, 0);
  await controller.save(request("tenant_owner"), { image });
  assert.deepEqual(await controller.save(request("tenant_owner"), { image }), {
    logo_sha256: sha256,
  });
  assert.equal(saved, sha256);
  assert.equal(audits.length, 1);
  assert.equal(
    JSON.stringify(audits).includes(image),
    false,
    "the picture stays out of the audit log",
  );
  assert.deepEqual(await controller.remove(request("tenant_owner")), {
    logo_sha256: null,
  });
  assert.equal(audits.length, 2);
});

function helpDesk(applied, wanted, active = true) {
  const writes = [];
  const service = new HelpDeskTimeZoneService(
    {
      withTenant: async (_tenant, operation) =>
        operation({
          query: async (sql, values) => {
            if (sql.includes("lock_current_active_tenant"))
              return { rows: [{ active }] };
            if (sql.startsWith("SELECT zammad_instance_id"))
              return {
                rows: [
                  {
                    zammad_instance_id: INSTANCE,
                    time_zone: applied,
                    attempts: 2,
                  },
                ],
              };
            if (sql.startsWith("SELECT z.id"))
              return {
                rows: wanted
                  ? [
                      {
                        id: INSTANCE,
                        base_url: "http://desk.test",
                        service_secret_reference: "secret",
                        wanted,
                      },
                    ]
                  : [],
              };
            if (sql.startsWith("UPDATE"))
              writes.push({
                failed: sql.includes("attempts=attempts+1"),
                values,
              });
            return { rows: [] };
          },
        }),
    },
    {
      resolveCredentials: async () => ({
        apiToken: "token",
        jwtSecret: "signing",
      }),
    },
  );
  return { service, writes };
}

test("the help desk receives the workspace time zone, signed, and only when it differs", async (context) => {
  const sent = [];
  let status = 200;
  context.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({ url: String(url), init });
    return new Response("{}", { status });
  });
  const changed = helpDesk("Asia/Riyadh", "Europe/Paris");
  await changed.service.syncTenant(TENANT);
  assert.equal(sent.length, 1);
  assert.equal(
    sent[0].url,
    "http://desk.test/api/v1/wasalx/workspace/settings",
  );
  const { body, headers } = sent[0].init;
  assert.deepEqual(JSON.parse(body), {
    tenant_id: TENANT,
    instance_id: INSTANCE,
    time_zone: "Europe/Paris",
  });
  assert.equal(
    headers["x-wasalx-signature"],
    createHmac("sha256", "signing")
      .update(`${headers["x-wasalx-timestamp"]}\n${body}`)
      .digest("hex"),
  );
  assert.deepEqual(changed.writes, [
    { failed: false, values: [TENANT, INSTANCE, "Europe/Paris"] },
  ]);

  for (const [applied, wanted, active] of [
    ["Europe/Paris", "Europe/Paris"],
    ["Europe/Paris", null],
    ["Asia/Riyadh", "Europe/Paris", false],
  ]) {
    const idle = helpDesk(applied, wanted, active);
    await idle.service.syncTenant(TENANT);
    assert.deepEqual(idle.writes, []);
  }
  assert.equal(sent.length, 1);

  status = 404;
  const older = helpDesk("Asia/Riyadh", "Europe/Paris");
  await older.service.syncTenant(TENANT);
  assert.deepEqual(
    older.writes,
    [{ failed: true, values: [TENANT, 120] }],
    "a help desk without the add-on version is asked again later",
  );
});
