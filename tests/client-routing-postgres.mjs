import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { verifyRoutingPolicy } from "./routing-policy-postgres.mjs";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";

const admittedCurrent = "2026-08-09T12:00:00.123456Z";
const admittedRetired = "2026-03-09T12:00:00.123456Z";

/** Exercises the production controller and routing SQL through an RLS-enabled application connection. */
export async function verifyClientRoutingPostgres(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  await Promise.all([admin.connect(), app.connect()]);
  const tenants = [randomUUID(), randomUUID(), randomUUID()];
  const [tenantId, otherTenantId, emptyTenantId] = tenants;
  const instanceIds = tenants.map(() => randomUUID());
  const ownerIds = tenants.map(() => randomUUID());
  const versionIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const routeIds = new Map();
  const definitions = {
    current: {
      schemaVersion: 1,
      name: "Current routing",
      supportGroupIds: ["100"],
      fallback: { zammadGroupId: "999" },
      sources: [
        {
          id: "manual",
          name: "Manual",
          kind: "MANUAL",
          syncMode: "MANUAL",
          fieldMapping: {},
        },
      ],
      clients: [
        {
          id: "acme",
          name: "Acme",
          routeSourceId: "manual",
          zammadGroupId: "100",
          ownerId: "400",
          matchers: [
            { kind: "DOMAIN", sourceId: "manual", value: "acme.example" },
            { kind: "DOMAIN", sourceId: "manual", value: "example.com" },
          ],
        },
        {
          id: "vip",
          name: "VIP",
          routeSourceId: "manual",
          zammadGroupId: "200",
          ownerId: "300",
          matchers: [
            { kind: "EMAIL", sourceId: "manual", value: "vip@example.com" },
          ],
        },
      ],
    },
    retired: {
      schemaVersion: 1,
      name: "Retired routing",
      supportGroupIds: ["100"],
      fallback: { zammadGroupId: "998" },
      sources: [
        {
          id: "manual",
          name: "Manual",
          kind: "MANUAL",
          syncMode: "MANUAL",
          fieldMapping: {},
        },
      ],
      clients: [
        {
          id: "legacy",
          name: "Legacy",
          routeSourceId: "manual",
          zammadGroupId: "700",
          matchers: [
            { kind: "DOMAIN", sourceId: "manual", value: "old.example" },
          ],
        },
      ],
    },
    other: {
      schemaVersion: 1,
      name: "Other tenant routing",
      supportGroupIds: ["100"],
      fallback: { zammadGroupId: "997" },
      sources: [
        {
          id: "manual",
          name: "Manual",
          kind: "MANUAL",
          syncMode: "MANUAL",
          fieldMapping: {},
        },
      ],
      clients: [
        {
          id: "other",
          name: "Other",
          routeSourceId: "manual",
          zammadGroupId: "800",
          matchers: [
            { kind: "DOMAIN", sourceId: "manual", value: "other.example" },
          ],
        },
      ],
    },
  };
  definitions.noScope = {
    ...definitions.current,
    name: "No support scope",
    supportGroupIds: undefined,
    fallback: { zammadGroupId: "996" },
  };
  const claims = {
    tenantId,
    instanceId: instanceIds[0],
    subject: instanceIds[0],
    groupIds: [],
    groupAdmin: false,
  };
  const auth = { verify: async () => claims };
  const transaction = async (tenant, work) => {
    await app.query("BEGIN");
    try {
      await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
      const result = await work(app);
      await app.query("COMMIT");
      return result;
    } catch (error) {
      await app.query("ROLLBACK");
      throw error;
    }
  };
  const database = {
    rows: async (tenant, sql, values = []) =>
      transaction(
        tenant,
        async (client) => (await client.query(sql, values)).rows,
      ),
    withTenant: async (tenant, work) => transaction(tenant, work),
  };
  const controller = new ZammadInternalController(database, auth, {
    wake: async () => {},
  });
  const insertTenant = async (tenant, index) => {
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,$2,$3,'ACTIVE')",
      [tenant, `Routing fixture ${index}`, `routing-${tenant}`],
    );
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES($1,$2,$3,$4)",
      [
        ownerIds[index],
        `routing-owner-${tenant}`,
        `${tenant}@example.invalid`,
        `Routing owner ${index}`,
      ],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role,state) VALUES($1,$2,'tenant_owner','ACTIVE')",
      [tenant, ownerIds[index]],
    );
    await admin.query(
      `INSERT INTO zammad_instances
      (id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
      VALUES($1,$2,'https://routing.invalid','6.5.0','WORKING',$3,$4,$4,$5,$6)`,
      [
        instanceIds[index],
        tenant,
        `fixture://routing/${tenant}`,
        `routing-${tenant}`,
        `secret://tenants/${tenant}/zammad/service`,
        `secret://tenants/${tenant}/zammad/privacy`,
      ],
    );
  };
  const insertVersion = async (
    tenant,
    id,
    definition,
    state,
    activatedAt,
    retiredAt = null,
    version = state === "RETIRED" ? 1 : 2,
  ) => {
    const snapshot = createHash("sha256")
      .update(JSON.stringify(definition))
      .digest("hex");
    await admin.query(
      `INSERT INTO client_routing_versions
      (id,tenant_id,version,state,revision,definition,snapshot_sha256,created_by,activated_by,retired_by,activated_at,retired_at)
      VALUES($1,$2,$3,$4,1,$5::jsonb,$6,$7,$7,$8,$9::timestamptz,$10::timestamptz)`,
      [
        id,
        tenant,
        version,
        state,
        JSON.stringify(definition),
        snapshot,
        ownerIds[tenants.indexOf(tenant)],
        state === "RETIRED" ? ownerIds[tenants.indexOf(tenant)] : null,
        activatedAt,
        retiredAt,
      ],
    );
    for (const client of definition.clients) {
      for (const matcher of client.matchers) {
        await admin.query(
          `INSERT INTO client_routing_matchers
          (tenant_id,routing_version_id,source_id,route_source_id,client_id,client_name,zammad_group_id,owner_id,kind,value)
          VALUES($1,$2,'manual','manual',$3,$4,$5,$6,$7,$8)`,
          [
            tenant,
            id,
            client.id,
            client.name,
            client.zammadGroupId,
            client.ownerId ?? null,
            matcher.kind,
            matcher.value,
          ],
        );
      }
    }
  };
  const route = async ({
    tenant = tenantId,
    instance = instanceIds[0],
    ticket,
    article,
    sender,
    admittedAt = admittedCurrent,
    entryGroupId,
  }) => {
    claims.tenantId = tenant;
    claims.instanceId = instance;
    claims.subject = instance;
    const result = await controller.emailRouting("Bearer synthetic", {
      tenant_id: tenant,
      instance_id: instance,
      ticket_id: ticket,
      article_id: article,
      sender_email: sender,
      admitted_at: admittedAt,
      ...(entryGroupId === undefined ? {} : { entry_group_id: entryGroupId }),
    });
    routeIds.set(ticket, result.route_id);
    return result;
  };
  try {
    await insertTenant(tenantId, 0);
    await insertTenant(otherTenantId, 1);
    await insertTenant(emptyTenantId, 2);
    const owner = (index) => ({
      tenantId: tenants[index],
      userId: ownerIds[index],
      subject: `routing-owner-${tenants[index]}`,
      role: "tenant_owner",
    });
    await verifyRoutingPolicy(admin, owner(0), owner(1));
    await insertVersion(
      tenantId,
      versionIds[0],
      definitions.retired,
      "RETIRED",
      "2026-01-01T00:00:00Z",
      "2026-06-01T00:00:00Z",
    );
    await insertVersion(
      tenantId,
      versionIds[1],
      definitions.current,
      "ACTIVE",
      "2026-07-01T00:00:00Z",
    );
    await insertVersion(
      tenantId,
      versionIds[3],
      definitions.noScope,
      "RETIRED",
      "2026-09-01T00:00:00Z",
      "2026-10-01T00:00:00Z",
      3,
    );
    await insertVersion(
      otherTenantId,
      versionIds[2],
      definitions.other,
      "ACTIVE",
      "2026-07-01T00:00:00Z",
    );

    const exact = await route({
      ticket: 101,
      article: 1,
      sender: "VIP@EXAMPLE.COM",
      entryGroupId: 100,
    });
    assert.deepEqual(
      {
        status: exact.status,
        client_id: exact.client_id,
        matched_by: exact.matched_by,
        zammad_group_id: exact.zammad_group_id,
        owner_id: exact.owner_id,
      },
      {
        status: "MATCHED",
        client_id: "vip",
        matched_by: "EMAIL",
        zammad_group_id: "200",
        owner_id: "300",
      },
    );
    const domain = await route({
      ticket: 102,
      article: 2,
      sender: "agent@acme.example",
      entryGroupId: 100,
    });
    assert.deepEqual(
      {
        status: domain.status,
        client_id: domain.client_id,
        matched_by: domain.matched_by,
        zammad_group_id: domain.zammad_group_id,
      },
      {
        status: "MATCHED",
        client_id: "acme",
        matched_by: "DOMAIN",
        zammad_group_id: "100",
      },
    );
    const fallback = await route({
      ticket: 103,
      article: 3,
      sender: "unknown@example.net",
      entryGroupId: 100,
    });
    assert.deepEqual(
      {
        status: fallback.status,
        client_id: fallback.client_id,
        matched_by: fallback.matched_by,
        zammad_group_id: fallback.zammad_group_id,
      },
      {
        status: "FALLBACK",
        client_id: null,
        matched_by: "FALLBACK",
        zammad_group_id: "999",
      },
    );
    assert.equal(
      (
        await route({
          ticket: 104,
          article: 4,
          sender: "VIP@EXAMPLE.COM",
          entryGroupId: 200,
        })
      ).status,
      "UNCONFIGURED",
      "out-of-scope entry group",
    );
    assert.equal(
      (await route({ ticket: 105, article: 5, sender: "VIP@EXAMPLE.COM" }))
        .status,
      "UNCONFIGURED",
      "missing entry group",
    );
    const retired = await route({
      ticket: 106,
      article: 6,
      sender: "legacy@old.example",
      admittedAt: admittedRetired,
      entryGroupId: 100,
    });
    assert.deepEqual(
      {
        status: retired.status,
        routing_version_id: retired.routing_version_id,
        client_id: retired.client_id,
        matched_by: retired.matched_by,
        zammad_group_id: retired.zammad_group_id,
      },
      {
        status: "MATCHED",
        routing_version_id: versionIds[0],
        client_id: "legacy",
        matched_by: "DOMAIN",
        zammad_group_id: "700",
      },
    );
    const betweenVersions = await route({
      ticket: 109,
      article: 9,
      sender: "legacy@old.example",
      admittedAt: "2026-06-15T12:00:00.123456Z",
      entryGroupId: 100,
    });
    assert.equal(betweenVersions.status, "UNCONFIGURED");
    const currentWithoutLegacy = await route({
      ticket: 110,
      article: 10,
      sender: "legacy@old.example",
      admittedAt: admittedCurrent,
      entryGroupId: 100,
    });
    assert.equal(currentWithoutLegacy.status, "FALLBACK");
    const noScope = await route({
      ticket: 111,
      article: 11,
      sender: "VIP@EXAMPLE.COM",
      admittedAt: "2026-09-15T12:00:00.123456Z",
      entryGroupId: 100,
    });
    assert.deepEqual(
      {
        status: noScope.status,
        routing_version_id: noScope.routing_version_id,
        client_id: noScope.client_id,
        matched_by: noScope.matched_by,
      },
      {
        status: "UNCONFIGURED",
        routing_version_id: undefined,
        client_id: undefined,
        matched_by: undefined,
      },
    );
    const otherTenantRuleIgnored = await route({
      ticket: 107,
      article: 7,
      sender: "person@other.example",
      entryGroupId: 100,
    });
    assert.equal(
      otherTenantRuleIgnored.status,
      "FALLBACK",
      "another tenant's routing rule must be invisible",
    );
    assert.equal(
      (
        await route({
          tenant: emptyTenantId,
          instance: instanceIds[2],
          ticket: 108,
          article: 8,
          sender: "person@other.example",
          entryGroupId: 100,
        })
      ).status,
      "UNCONFIGURED",
      "no version must remain unconfigured",
    );

    const stored = (
      await admin.query(
        `SELECT zammad_ticket_id, zammad_instance_id, source_article_id, client_routing_version_id,
      client_route_status, client_id, client_route_matched_by FROM zammad_email_routes WHERE tenant_id=$1 ORDER BY zammad_ticket_id`,
        [tenantId],
      )
    ).rows;
    assert.deepEqual(stored, [
      {
        zammad_ticket_id: "101",
        zammad_instance_id: instanceIds[0],
        source_article_id: "1",
        client_routing_version_id: versionIds[1],
        client_route_status: "MATCHED",
        client_id: "vip",
        client_route_matched_by: "EMAIL",
      },
      {
        zammad_ticket_id: "102",
        zammad_instance_id: instanceIds[0],
        source_article_id: "2",
        client_routing_version_id: versionIds[1],
        client_route_status: "MATCHED",
        client_id: "acme",
        client_route_matched_by: "DOMAIN",
      },
      {
        zammad_ticket_id: "103",
        zammad_instance_id: instanceIds[0],
        source_article_id: "3",
        client_routing_version_id: versionIds[1],
        client_route_status: "FALLBACK",
        client_id: null,
        client_route_matched_by: "FALLBACK",
      },
      {
        zammad_ticket_id: "104",
        zammad_instance_id: instanceIds[0],
        source_article_id: "4",
        client_routing_version_id: null,
        client_route_status: "UNCONFIGURED",
        client_id: null,
        client_route_matched_by: null,
      },
      {
        zammad_ticket_id: "105",
        zammad_instance_id: instanceIds[0],
        source_article_id: "5",
        client_routing_version_id: null,
        client_route_status: "UNCONFIGURED",
        client_id: null,
        client_route_matched_by: null,
      },
      {
        zammad_ticket_id: "106",
        zammad_instance_id: instanceIds[0],
        source_article_id: "6",
        client_routing_version_id: versionIds[0],
        client_route_status: "MATCHED",
        client_id: "legacy",
        client_route_matched_by: "DOMAIN",
      },
      {
        zammad_ticket_id: "107",
        zammad_instance_id: instanceIds[0],
        source_article_id: "7",
        client_routing_version_id: versionIds[1],
        client_route_status: "FALLBACK",
        client_id: null,
        client_route_matched_by: "FALLBACK",
      },
      {
        zammad_ticket_id: "109",
        zammad_instance_id: instanceIds[0],
        source_article_id: "9",
        client_routing_version_id: null,
        client_route_status: "UNCONFIGURED",
        client_id: null,
        client_route_matched_by: null,
      },
      {
        zammad_ticket_id: "110",
        zammad_instance_id: instanceIds[0],
        source_article_id: "10",
        client_routing_version_id: versionIds[1],
        client_route_status: "FALLBACK",
        client_id: null,
        client_route_matched_by: "FALLBACK",
      },
      {
        zammad_ticket_id: "111",
        zammad_instance_id: instanceIds[0],
        source_article_id: "11",
        client_routing_version_id: null,
        client_route_status: "UNCONFIGURED",
        client_id: null,
        client_route_matched_by: null,
      },
    ]);
    assert.equal(routeIds.size, 11);
    return {
      exact: "EMAIL",
      domain: "DOMAIN",
      fallback: "FALLBACK",
      retired: "RETIRED",
      isolation: "passed",
      stored_pins: stored.length,
    };
  } finally {
    await app.query("ROLLBACK").catch(() => {});
    // Tenant creation writes immutable history in the disposable scenario database.
    await Promise.all([admin.end(), app.end()]);
  }
}
