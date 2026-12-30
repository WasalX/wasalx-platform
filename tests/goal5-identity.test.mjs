import assert from "node:assert/strict";
import test from "node:test";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";
import { IdentityProvidersService } from "../services/control-api/dist/identity-providers.service.js";
import { SignInHistoryService } from "../services/control-api/dist/sign-in-history.service.js";
import { IdentityOffboardingService } from "../services/control-api/dist/identity-offboarding.service.js";
import { providerInput } from "../services/control-api/dist/company-sign-in.controller.js";

const alias = "company-saml";

test("SAML adapter validates the certificate and keeps verified-domain and step-up policy", async () => {
  const calls = [];
  const service = new IdentityProvidersService({
    enabled: true,
    admin: async (method, path, body) => {
      calls.push({ method, path, body });
      if (path.endsWith("/mappers"))
        return method === "GET"
          ? Response.json([])
          : new Response(null, { status: 201 });
      if (method === "GET") return new Response(null, { status: 404 });
      return new Response(null, { status: method === "POST" ? 201 : 204 });
    },
  });
  const certificate = "-----BEGIN CERTIFICATE-----MIIB-----END CERTIFICATE-----";
  const input = providerInput({
    name: "Acme SAML", protocol: "saml", samlEntityId: "https://idp.example.test/entity",
    samlSsoUrl: "https://idp.example.test/sso", samlCertificate: certificate, expectedVersion: 0,
  });
  assert.equal(input.samlCertificate, certificate);
  const metadata = service.discoverSaml(
    "https://idp.example.test/entity",
    "https://idp.example.test/sso",
    certificate,
  );
  assert.equal(metadata?.protocol, "saml");
  assert.equal(
    service.discoverSaml(
      "http://idp.example.test/entity",
      "https://idp.example.test/sso",
      certificate,
    ),
    null,
  );
  assert.equal(
    service.discoverSaml(
      "https://idp.example.test/entity",
      "https://idp.example.test/sso",
      "invalid",
    ),
    null,
  );
  await service.save({
    protocol: "saml",
    alias,
    name: "Acme SAML",
    clientId: "https://idp.example.test/entity",
    metadata,
    domains: ["acme.example"],
  });
  const instance = calls.find(
    ({ path }) => path === "/identity-provider/instances",
  ).body;
  assert.equal(instance.providerId, "saml");
  assert.equal(instance.enabled, true);
  assert.equal(instance.postBrokerLoginFlowAlias, "wasalx-company-step-up");
  assert.equal(instance.config.wantAssertionsSigned, "true");
  assert.equal(instance.config.filteredByClaim, "true");
  assert.equal(instance.config.claimFilterName, "email");
  const claimFilter = new RegExp(instance.config.claimFilterValue.replace("(?i)", ""), "i");
  assert.equal(claimFilter.test("alice@acme.example"), true);
  assert.equal(claimFilter.test("alice@evil.example"), false);
  assert.equal(
    instance.config.signingCertificate,
    "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
  );
});

test("final offboarding disables the identity before revoking all sessions", async () => {
  const calls = [];
  const service = new IdentityAccountsService();
  service.admin = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "GET")
      return Response.json({
        id: "subject",
        username: "person@example.test",
        enabled: true,
      });
    if (method === "PUT") return new Response(null, { status: 204 });
    return new Response(null, { status: 204 });
  };
  await service.offboard("subject");
  assert.deepEqual(
    calls.map(({ method, path }) => [method, path]),
    [
      ["GET", "/users/subject"],
      ["PUT", "/users/subject"],
      ["POST", "/users/subject/logout"],
    ],
  );
  assert.equal(calls[1].body.enabled, false);
});

test("security history uses a bounded descending cursor page", async () => {
  const requests = [];
  const service = new SignInHistoryService(
    {
      rows: async (_tenant, sql, values) => {
        requests.push({ sql, values });
        return [
          {
            id: "00000000-0000-4000-8000-000000000002",
            action: "account.password_changed",
            created_at: "2026-01-02T00:00:00.000Z",
          },
          {
            id: "00000000-0000-4000-8000-000000000001",
            action: "account.name_changed",
            created_at: "2026-01-01T00:00:00.000Z",
          },
        ];
      },
    },
    {},
  );
  const page = await service.page("tenant", "user", null, 1);
  assert.equal(page.events.length, 1);
  assert.equal(page.next_cursor, "00000000-0000-4000-8000-000000000002");
  assert.match(requests[0].sql, /ORDER BY created_at DESC,id DESC/u);
  assert.equal(requests[0].values[3], 2);
});

import { TenantAdministrationController } from "../services/control-api/dist/tenant-administration.controller.js";

test("membership removal only offboards after the last active workspace is gone", async () => {
  const request = {
    id: "offboard-request",
    principal: {
      subject: "owner-subject",
      userId: "10000000-0000-4000-8000-000000000001",
      tenantId: "20000000-0000-4000-8000-000000000002",
      email: "owner@example.test",
      displayName: "Owner",
      role: "tenant_owner",
      authenticatedAt: Math.floor(Date.now() / 1000),
      authenticationMethods: ["mfa"],
    },
  };
  const target = {
    id: "30000000-0000-4000-8000-000000000003",
    user_id: "40000000-0000-4000-8000-000000000004",
    oidc_subject: "target-subject",
    email: "target@example.test",
    display_name: "Target",
    role: "agent",
    state: "ACTIVE",
    version: 1,
    whatsapp_numbers: [],
  };
  const makeDatabase = (stillActive) => {
    const auditRows = [];
    const client = {
      query: async (sql) => {
        if (
          sql.includes("lock_tenant_membership_writes") ||
          sql.includes("lock_identity_membership_writes")
        )
          return { rows: [] };
        if (
          sql.includes("SELECT EXISTS") &&
          sql.includes("app.resolve_oidc_memberships")
        )
          return { rows: [{ active: stillActive }] };
        if (sql.includes("INSERT INTO identity_offboarding_jobs"))
          return { rows: [{ id: "job-1" }], rowCount: 1 };
        if (sql.startsWith("SELECT privileged_reauth_minutes"))
          return { rows: [{ privileged_reauth_minutes: 15 }] };
        if (sql.includes("WHERE tenant_id=$1 AND user_id=$2"))
          return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
        if (sql.includes("FOR UPDATE OF m")) return { rows: [target] };
        if (sql.startsWith("DELETE FROM tenant_memberships"))
          return { rows: [] };
        if (sql.includes("INSERT INTO audit_events")) {
          auditRows.push(sql);
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    };
    return {
      auditRows,
      withTenant: async (_tenant, operation) => operation(client),
      hasActiveMembership: async () => stillActive,
    };
  };
  for (const stillActive of [true, false]) {
    const database = makeDatabase(stillActive);
    const offboarded = [];
    const controller = new TenantAdministrationController(
      database,
      {},
      {},
      { wake() {} },
      { wake() {} },
      {
        enabled: true,
        offboard: async (subject) => {
          offboarded.push(subject);
        },
      },
    );
    assert.deepEqual(
      await controller.removeMember(request, target.id, { expectedVersion: 1 }),
      { id: target.id, removed: true },
    );
    assert.deepEqual(offboarded, []);
    assert.equal(database.auditRows.length, stillActive ? 1 : 2);
  }
});

test("membership deletion stays intact when Keycloak offboarding fails", async () => {
  const request = {
    id: "failed-offboard",
    principal: {
      subject: "owner",
      userId: "10000000-0000-4000-8000-000000000001",
      tenantId: "20000000-0000-4000-8000-000000000002",
      email: "owner@example.test",
      displayName: "Owner",
      role: "tenant_owner",
      authenticatedAt: Math.floor(Date.now() / 1000),
      authenticationMethods: ["mfa"],
    },
  };
  const target = {
    id: "30000000-0000-4000-8000-000000000003",
    user_id: "40000000-0000-4000-8000-000000000004",
    oidc_subject: "target-subject",
    email: "target@example.test",
    display_name: "Target",
    role: "agent",
    state: "ACTIVE",
    version: 1,
    whatsapp_numbers: [],
  };
  let deleted = false;
  const client = {
    query: async (sql) => {
      if (
        sql.includes("lock_tenant_membership_writes") ||
        sql.includes("lock_identity_membership_writes")
      )
        return { rows: [] };
      if (sql.includes("SELECT EXISTS") && sql.includes("app.resolve_oidc_memberships"))
        return { rows: [{ active: false }] };
      if (sql.includes("INSERT INTO identity_offboarding_jobs"))
        throw new Error("database commit failed");
      if (sql.startsWith("SELECT privileged_reauth_minutes"))
        return { rows: [{ privileged_reauth_minutes: 15 }] };
      if (sql.includes("WHERE tenant_id=$1 AND user_id=$2"))
        return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
      if (sql.includes("FOR UPDATE OF m")) return { rows: [target] };
      if (sql.startsWith("DELETE FROM tenant_memberships")) {
        deleted = true;
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO audit_events")) return { rows: [] };
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const controller = new TenantAdministrationController(
    { withTenant: async (_tenant, operation) => operation(client) },
    {},
    {},
    { wake() {} },
    { wake() {} },
    {
      enabled: true,
      offboard: async () => {
        throw new Error("Keycloak unavailable");
      },
    },
  );
  await assert.rejects(
    () => controller.removeMember(request, target.id, { expectedVersion: 1 }),
    /database commit failed/u,
  );
  assert.equal(deleted, false);
});

function offboardingTask() {
  return { id: "50000000-0000-4000-8000-000000000005", tenantId: "20000000-0000-4000-8000-000000000002", subject: "target-subject", userId: "40000000-0000-4000-8000-000000000004", requestedBy: "10000000-0000-4000-8000-000000000001", requestId: "offboard-request", attempts: 1, maxAttempts: 8, fencingToken: 1 };
}

function offboardingDatabase(task, active = false) {
  const events = [];
  let leaseId;
  return {
    events,
    setLeaseId: (value) => { leaseId = value; },
    claimIdentityOffboardingJobs: async () => [task],
    failIdentityOffboardingJob: async (_task, _lease, failure) => { events.push({ type: "failed", failure }); return true; },
    withTenant: async (_tenant, operation) => operation({
      query: async (sql) => {
        if (sql.includes("lock_identity_membership_writes")) { events.push({ type: "lock" }); return { rows: [] }; }
        if (sql.includes("SELECT state,lease_id,fencing_token")) return { rows: [{ state: "RUNNING", lease_id: leaseId, fencing_token: 1 }] };
        if (sql.includes("app.resolve_oidc_memberships")) return { rows: [{ active }] };
        if (sql.startsWith("UPDATE identity_offboarding_jobs")) { events.push({ type: "completed" }); return { rowCount: 1, rows: [] }; }
        if (sql.includes("INSERT INTO audit_events")) { events.push({ type: "audit" }); return { rows: [] }; }
        throw new Error(`unexpected worker query: ${sql}`);
      },
    }),
  };
}

test("offboarding worker retries an external failure after the committed queue row", async () => {
  const task = offboardingTask();
  const database = offboardingDatabase(task);
  const service = new IdentityOffboardingService(database, { get enabled() { return true; }, offboard: async () => { throw new Error("Keycloak unavailable"); } });
  database.setLeaseId(service.leaseId);
  await service.drainOnce();
  assert.equal(database.events.some((event) => event.type === "failed"), true);
  assert.equal(database.events.some((event) => event.type === "completed"), false);
});

test("offboarding worker completes the committed queue row and audits success", async () => {
  const task = offboardingTask();
  const database = offboardingDatabase(task);
  let calls = 0;
  const service = new IdentityOffboardingService(database, { get enabled() { return true; }, offboard: async () => { calls += 1; } });
  database.setLeaseId(service.leaseId);
  await service.drainOnce();
  assert.equal(calls, 1);
  assert.deepEqual(database.events.map((event) => event.type), ["lock", "completed", "audit"]);
});

test("identity membership serialization is shared by invitation inserts and offboarding", async () => {
  const migration = await (
    await import("node:fs/promises")
  ).readFile(
    new URL(
      "../services/control-api/migrations/0291_identity_membership_serialization.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(migration, /lock_identity_membership_writes/u);
  assert.match(migration, /tenant_memberships_identity_serialization/u);
  assert.match(
    migration,
    /pg_advisory_xact_lock\(hashtextextended\('identity-membership:'/u,
  );
});
