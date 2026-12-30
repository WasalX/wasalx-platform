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
  const certificate =
    "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";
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
  assert.equal(
    instance.config.signingCertificate,
    "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
  );
  assert.equal(instance.config.filteredByClaim, "true");
  assert.equal(instance.config.claimFilterName, "email");
  assert.match(instance.config.claimFilterValue, /acme\\.example/u);
});

test("SAML certificate input accepts PEM line breaks and canonicalizes one-line API values", async () => {
  const service = new IdentityProvidersService({
    enabled: true,
    admin: async () => new Response(null, { status: 404 }),
  });
  const oneLine =
    "-----BEGIN CERTIFICATE----- MIIB\n -----END CERTIFICATE-----";
  assert.equal(
    service.discoverSaml(
      "https://idp.example.test/entity",
      "https://idp.example.test/sso",
      oneLine,
    )?.signingCertificate,
    "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
  );
  assert.equal(
    providerInput({
      name: "Acme",
      protocol: "saml",
      samlEntityId: "https://idp.example.test/entity",
      samlSsoUrl: "https://idp.example.test/sso",
      samlCertificate:
        "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
      expectedVersion: 0,
    }).samlCertificate,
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
          sql.includes("person.oidc_subject")
        )
          return { rows: [{ active: stillActive }] };
        if (sql.startsWith("SELECT privileged_reauth_minutes"))
          return { rows: [{ privileged_reauth_minutes: 15 }] };
        if (sql.includes("WHERE tenant_id=$1 AND user_id=$2"))
          return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
        if (sql.includes("FOR UPDATE OF m")) return { rows: [target] };
        if (sql.startsWith("DELETE FROM tenant_memberships"))
          return { rows: [] };
        if (sql.includes("INSERT INTO identity_offboarding_jobs"))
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

test("membership deletion is committed before remote offboarding runs", async () => {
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
      if (sql.includes("SELECT EXISTS") && sql.includes("person.oidc_subject"))
        return { rows: [{ active: false }] };
      if (sql.startsWith("SELECT privileged_reauth_minutes"))
        return { rows: [{ privileged_reauth_minutes: 15 }] };
      if (sql.includes("WHERE tenant_id=$1 AND user_id=$2"))
        return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
      if (sql.includes("FOR UPDATE OF m")) return { rows: [target] };
      if (sql.startsWith("DELETE FROM tenant_memberships")) {
        deleted = true;
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO identity_offboarding_jobs"))
        return { rows: [] };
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
  await controller.removeMember(request, target.id, { expectedVersion: 1 });
  assert.equal(deleted, true);
});

test("a failed membership transaction cannot trigger remote offboarding", async () => {
  const request = {
    id: "failed-transaction",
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
  const client = {
    query: async (sql) => {
      if (
        sql.includes("lock_tenant_membership_writes") ||
        sql.includes("lock_identity_membership_writes")
      )
        return { rows: [] };
      if (sql.includes("SELECT EXISTS") && sql.includes("person.oidc_subject"))
        return { rows: [{ active: false }] };
      if (sql.startsWith("SELECT privileged_reauth_minutes"))
        return { rows: [{ privileged_reauth_minutes: 15 }] };
      if (sql.includes("WHERE tenant_id=$1 AND user_id=$2"))
        return { rows: [{ role: "tenant_owner", state: "ACTIVE" }] };
      if (sql.includes("FOR UPDATE OF m")) return { rows: [target] };
      if (sql.startsWith("DELETE FROM tenant_memberships"))
        throw new Error("database commit failed");
      throw new Error(`unexpected query: ${sql}`);
    },
  };
  const remoteCalls = [];
  const controller = new TenantAdministrationController(
    { withTenant: async (_tenant, operation) => operation(client) },
    {},
    {},
    { wake() {} },
    { wake() {} },
    { enabled: true, offboard: async () => remoteCalls.push("offboard") },
  );
  await assert.rejects(
    () => controller.removeMember(request, target.id, { expectedVersion: 1 }),
    /database commit failed/u,
  );
  assert.deepEqual(remoteCalls, []);
});

test("offboarding worker retries remote failures", async () => {
  const database = {
    claimIdentityOffboarding: async () => [
      { subject: "target-subject", user_id: "user", attempts: 1 },
    ],
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
    failIdentityOffboarding: async (subject, code) => {
      database.failure = { subject, code };
    },
  };
  const worker = new IdentityOffboardingService(database, {
    enabled: true,
    offboard: async () => {
      throw Object.assign(new Error("remote down"), { code: "REMOTE_DOWN" });
    },
  });
  await worker.tick();
  assert.deepEqual(database.failure, {
    subject: "target-subject",
    code: "REMOTE_DOWN",
  });
});

test("identity membership serialization is shared by invitation inserts and offboarding", async () => {
  const migration = await (
    await import("node:fs/promises")
  ).readFile(
    new URL(
      "../services/control-api/migrations/0293_identity_membership_serialization.sql",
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
