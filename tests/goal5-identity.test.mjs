import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import test from "node:test";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";
import { IdentityProvidersService } from "../services/control-api/dist/identity-providers.service.js";
import { SignInHistoryService } from "../services/control-api/dist/sign-in-history.service.js";
import { IdentityOffboardingService } from "../services/control-api/dist/identity-offboarding.service.js";
import { identityOffboardingMaxAttemptsFromEnvironment } from "../services/control-api/dist/identity-offboarding-policy.js";
import { providerInput } from "../services/control-api/dist/company-sign-in.controller.js";

const alias = "company-saml";

// Self-signed for idp.example.test. Only the public certificate is needed.
const certificate = `-----BEGIN CERTIFICATE-----
MIIBeDCCAR6gAwIBAgIBATAKBggqhkjOPQQDAjAbMRkwFwYDVQQDDBBpZHAuZXhh
bXBsZS50ZXN0MB4XDTI3MDEwMTA1MjkxM1oXDTM2MTIyOTA1MjkxM1owGzEZMBcG
A1UEAwwQaWRwLmV4YW1wbGUudGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IA
BBSDqkOiVKLv4Q2S039aM0EQLRj4iLqwgcfq0ZCSleMHrIu/45OjClgMChQmKEjA
GNHAGmcZkS5UrKISqw/PK+2jUzBRMB0GA1UdDgQWBBT/UdJcWjJScSKNEnIH+IMG
hYnQKDAfBgNVHSMEGDAWgBT/UdJcWjJScSKNEnIH+IMGhYnQKDAPBgNVHRMBAf8E
BTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQC3g0g1VBQ3XQjDXMsElwJAKfKhZJaR
/CcxfcXTvetq7gIgX7A4s3lobAtQfPcmFJ1IezhejkivO9SFw0ElcCpmRF8=
-----END CERTIFICATE-----`;
const der = new X509Certificate(certificate).raw;

// Keycloak 26.8.2 SAMLEndpoint strips whitespace, then XMLSignatureUtil adds the armor.
function readBrokerCertificate(value) {
  return new X509Certificate(
    `-----BEGIN CERTIFICATE-----\n${value.replace(/\s/gu, "")}\n-----END CERTIFICATE-----`,
  );
}

function samlAdapter(existing) {
  const writes = [];
  const mappers = [];
  const service = new IdentityProvidersService({
    enabled: true,
    admin: async (method, path, body) => {
      if (path.endsWith("/mappers")) {
        if (method === "GET") return Response.json(mappers);
        mappers.push(body);
        return new Response(null, { status: 201 });
      }
      if (method === "GET")
        return existing
          ? Response.json(existing)
          : new Response(null, { status: 404 });
      writes.push({ method, path, body });
      return new Response(null, { status: method === "POST" ? 201 : 204 });
    },
  });
  return { service, writes, mappers };
}

for (const method of ["POST", "PUT"]) {
  test(`SAML ${method} sends one broker-readable signing certificate and preserves step-up and domain settings`, async () => {
    const { service, writes, mappers } = samlAdapter(
      method === "PUT"
        ? {
            providerId: "saml",
            config: { signingCertificate: certificate },
          }
        : null,
    );
    const metadata = service.discoverSaml(
      "https://idp.example.test/entity",
      "https://idp.example.test/sso",
      certificate,
    );
    assert.equal(metadata?.protocol, "saml");
    await service.save({
      protocol: "saml",
      alias,
      name: "Acme SAML",
      clientId: metadata.entityId,
      metadata,
      domains: ["acme.example"],
    });
    assert.equal(metadata.signingCertificate, certificate);
    assert.equal(writes.length, 1);
    const [{ method: verb, path, body: instance }] = writes;
    assert.equal(verb, method);
    assert.equal(
      path,
      method === "POST"
        ? "/identity-provider/instances"
        : `/identity-provider/instances/${alias}`,
    );
    assert.equal(instance.providerId, "saml");
    assert.deepEqual(
      mappers.find(({ name }) => name === "asserted-email"),
      {
        name: "asserted-email",
        identityProviderAlias: alias,
        identityProviderMapper: "saml-username-idp-mapper",
        config: {
          syncMode: "INHERIT",
          template: "saml:${ATTRIBUTE.email}",
          target: "BROKER_USERNAME",
        },
      },
    );
    assert.equal(instance.enabled, true);
    assert.equal(instance.postBrokerLoginFlowAlias, "wasalx-company-step-up");
    assert.equal(instance.config.validateSignature, "true");
    assert.equal(instance.config.wantAssertionsSigned, "true");
    assert.equal(instance.config.principalType, "SUBJECT");
    assert.equal(instance.config.entityId, metadata.entityId);
    assert.equal(
      instance.config.singleSignOnServiceUrl,
      metadata.singleSignOnServiceUrl,
    );
    assert.deepEqual(
      readBrokerCertificate(instance.config.signingCertificate).raw,
      der,
    );
    assert.equal(instance.config.signingCertificate, der.toString("base64"));
    assert.equal(instance.config.filteredByClaim, "true");
    assert.equal(instance.config.claimFilterName, "email");
    assert.equal(
      instance.config.claimFilterValue,
      "(?i)[^@]+@(?:acme\\.example)",
    );
  });
}

test("domain changes repair legacy SAML PEM and leave compact certificates intact", async () => {
  for (const signingCertificate of [certificate, der.toString("base64")]) {
    const { service, writes } = samlAdapter({
      providerId: "saml",
      enabled: true,
      postBrokerLoginFlowAlias: "wasalx-company-step-up",
      config: {
        signingCertificate,
        validateSignature: "true",
        wantAssertionsSigned: "true",
      },
    });
    await service.setDomains(alias, []);
    assert.equal(writes.length, 1);
    const [{ method, body }] = writes;
    assert.equal(method, "PUT");
    assert.equal(body.enabled, false);
    assert.equal(body.postBrokerLoginFlowAlias, "wasalx-company-step-up");
    assert.equal(body.config.claimFilterValue, "(?!)");
    assert.equal(body.config.validateSignature, "true");
    assert.equal(body.config.wantAssertionsSigned, "true");
    assert.equal(body.config.signingCertificate, der.toString("base64"));
  }
});

test("enabling a legacy SAML provider installs the assertion mapper once", async () => {
  const { service, mappers } = samlAdapter({
    providerId: "saml",
    config: { signingCertificate: certificate },
  });
  mappers.push({ name: "email" });
  await service.setDomains(alias, ["acme.example"]);
  await service.setDomains(alias, ["other.example"]);
  assert.deepEqual(
    mappers.map(({ name }) => name),
    ["email", "asserted-email"],
  );
});

test("a malformed legacy SAML certificate cannot enable the broker", async () => {
  for (const signingCertificate of [
    undefined,
    "MIIB",
    certificate + certificate,
  ]) {
    const { service, writes } = samlAdapter({
      providerId: "saml",
      enabled: false,
      config: { signingCertificate },
    });
    await assert.rejects(service.setDomains(alias, ["acme.example"]), {
      name: "ServiceUnavailableException",
    });
    assert.deepEqual(writes, []);
    await service.setDomains(alias, []);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.enabled, false);
  }
});

test("SAML certificate input canonicalizes line breaks and one-line API values as PEM", () => {
  const { service } = samlAdapter();
  for (const value of [
    certificate,
    certificate.replaceAll("\n", " "),
    certificate.replaceAll("\n", "\r\n"),
  ]) {
    assert.equal(
      service.discoverSaml(
        "https://idp.example.test/entity",
        "https://idp.example.test/sso",
        value,
      )?.signingCertificate,
      certificate,
    );
    assert.equal(
      providerInput({
        name: "Acme",
        protocol: "saml",
        samlEntityId: "https://idp.example.test/entity",
        samlSsoUrl: "https://idp.example.test/sso",
        samlCertificate: value,
        expectedVersion: 0,
      }).samlCertificate,
      certificate,
    );
  }
  assert.equal(
    service.discoverSaml(
      "http://idp.example.test/entity",
      "https://idp.example.test/sso",
      certificate,
    ),
    null,
  );
  for (const invalid of [
    "invalid",
    "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----",
    `-----BEGIN CERTIFICATE-----\n${Buffer.concat([der, der]).toString("base64")}\n-----END CERTIFICATE-----`,
    der.toString("base64"),
    certificate + certificate,
  ]) {
    assert.equal(
      service.discoverSaml(
        "https://idp.example.test/entity",
        "https://idp.example.test/sso",
        invalid,
      ),
      null,
    );
  }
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
      {
        subject: "target-subject",
        user_id: "user",
        attempts: 1,
        claim_token: "claim-1",
      },
    ],
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
    failIdentityOffboarding: async (subject, _claimToken, code) => {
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

test("identity offboarding retry ceilings reject invalid configuration", () => {
  assert.equal(identityOffboardingMaxAttemptsFromEnvironment({}), 8);
  assert.equal(
    identityOffboardingMaxAttemptsFromEnvironment({
      IDENTITY_OFFBOARDING_MAX_ATTEMPTS: "3",
    }),
    3,
  );
  for (const value of ["0", "26", "1.5", "no limit"])
    assert.throws(
      () =>
        identityOffboardingMaxAttemptsFromEnvironment({
          IDENTITY_OFFBOARDING_MAX_ATTEMPTS: value,
        }),
      /IDENTITY_OFFBOARDING_MAX_ATTEMPTS/u,
    );
});

test("offboarding worker stops retrying after the terminal ceiling", async () => {
  const job = {
    subject: "target-subject",
    user_id: "user",
    attempts: 0,
    max_attempts: 2,
    claim_token: "claim-0",
  };
  let state = "PENDING",
    remoteCalls = 0,
    failure;
  const database = {
    claimIdentityOffboarding: async () => {
      if (state === "FAILED_TERMINAL" || job.attempts >= job.max_attempts)
        return [];
      job.attempts += 1;
      state = "PROCESSING";
      return [{ ...job, claim_token: `claim-${job.attempts}` }];
    },
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      state = "SUCCEEDED";
    },
    failIdentityOffboarding: async (_subject, _claimToken, code) => {
      state =
        job.attempts >= job.max_attempts
          ? "FAILED_TERMINAL"
          : "FAILED_RETRYABLE";
      failure = {
        state,
        code,
        attempts: job.attempts,
        max_attempts: job.max_attempts,
      };
      return failure;
    },
  };
  const worker = new IdentityOffboardingService(database, {
    enabled: true,
    offboard: async () => {
      remoteCalls += 1;
      throw Object.assign(new Error("remote down"), { code: "REMOTE_DOWN" });
    },
  });
  await worker.tick();
  await worker.tick();
  await worker.tick();
  assert.equal(remoteCalls, 2);
  assert.deepEqual(failure, {
    state: "FAILED_TERMINAL",
    code: "REMOTE_DOWN",
    attempts: 2,
    max_attempts: 2,
  });
  assert.equal(state, "FAILED_TERMINAL");
});

test("offboarding worker retries a transient failure and completes success", async () => {
  const job = {
    subject: "target-subject",
    user_id: "user",
    attempts: 0,
    max_attempts: 3,
    claim_token: "claim-0",
  };
  let state = "PENDING",
    remoteCalls = 0;
  const database = {
    claimIdentityOffboarding: async () => {
      if (state === "SUCCEEDED" || state === "FAILED_TERMINAL") return [];
      job.attempts += 1;
      state = "PROCESSING";
      return [{ ...job, claim_token: `claim-${job.attempts}` }];
    },
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      state = "SUCCEEDED";
    },
    failIdentityOffboarding: async () => {
      state = "FAILED_RETRYABLE";
      return { state, attempts: job.attempts, max_attempts: job.max_attempts };
    },
  };
  const worker = new IdentityOffboardingService(database, {
    enabled: true,
    offboard: async () => {
      remoteCalls += 1;
      if (remoteCalls === 1)
        throw Object.assign(new Error("temporary"), { code: "TEMPORARY" });
    },
  });
  await worker.tick();
  assert.equal(state, "FAILED_RETRYABLE");
  await worker.tick();
  assert.equal(remoteCalls, 2);
  assert.equal(state, "SUCCEEDED");
});

test("a stale completion after lease expiry cannot finish a reclaimed job", async () => {
  const completions = [];
  let claimCount = 0;
  const database = {
    claimIdentityOffboarding: async () => {
      claimCount += 1;
      return claimCount === 1
        ? [{ subject: "target-subject", claim_token: "stale-claim" }]
        : [{ subject: "target-subject", claim_token: "current-claim" }];
    },
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async (subject, claimToken) => {
      completions.push({ subject, claimToken });
      return claimToken === "current-claim";
    },
    failIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
  };
  const worker = new IdentityOffboardingService(database, {
    enabled: true,
    offboard: async () => {},
  });
  await worker.tick();
  await worker.tick();
  assert.deepEqual(completions, [
    { subject: "target-subject", claimToken: "stale-claim" },
    { subject: "target-subject", claimToken: "current-claim" },
  ]);
});

test("a stale failure after lease expiry cannot schedule a reclaimed job", async () => {
  const failures = [];
  const database = {
    claimIdentityOffboarding: async () => [
      { subject: "target-subject", claim_token: "expired-claim" },
    ],
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
    failIdentityOffboarding: async (subject, claimToken, code) => {
      failures.push({ subject, claimToken, code });
      return null;
    },
  };
  const worker = new IdentityOffboardingService(database, {
    enabled: true,
    offboard: async () => {
      throw Object.assign(new Error("remote down"), { code: "REMOTE_DOWN" });
    },
  });
  await worker.tick();
  assert.deepEqual(failures, [
    {
      subject: "target-subject",
      claimToken: "expired-claim",
      code: "REMOTE_DOWN",
    },
  ]);
});

test("current claim token is required for success and failure transitions", async () => {
  const calls = [];
  const successDatabase = {
    claimIdentityOffboarding: async () => [
      { subject: "target-subject", claim_token: "success-claim" },
    ],
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async (subject, claimToken) => {
      calls.push(["complete", subject, claimToken]);
      return true;
    },
    failIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
  };
  await new IdentityOffboardingService(successDatabase, {
    enabled: true,
    offboard: async () => {},
  }).tick();
  const failureDatabase = {
    claimIdentityOffboarding: async () => [
      { subject: "target-subject", claim_token: "failure-claim" },
    ],
    hasActiveMembership: async () => false,
    completeIdentityOffboarding: async () => {
      throw new Error("unexpected");
    },
    failIdentityOffboarding: async (subject, claimToken, code) => {
      calls.push(["fail", subject, claimToken, code]);
      return { state: "FAILED_TERMINAL", attempts: 8, max_attempts: 8 };
    },
  };
  await new IdentityOffboardingService(failureDatabase, {
    enabled: true,
    offboard: async () => {
      throw Object.assign(new Error("remote down"), { code: "REMOTE_DOWN" });
    },
  }).tick();
  assert.deepEqual(calls, [
    ["complete", "target-subject", "success-claim"],
    ["fail", "target-subject", "failure-claim", "REMOTE_DOWN"],
  ]);
});

test("identity offboarding claim excludes terminal and exhausted jobs", async () => {
  const source = await (
    await import("node:fs/promises")
  ).readFile(
    new URL("../services/control-api/src/database.service.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /state='FAILED_TERMINAL'/u);
  assert.match(source, /attempts<max_attempts/u);
  assert.match(source, /state IN \('PENDING','FAILED_RETRYABLE'\)/u);
  assert.match(source, /claim_token=gen_random_uuid\(\)/u);
  assert.match(source, /claim_token=\$2/u);
  assert.match(source, /lease_until>now\(\)/u);
});

test("identity offboarding retry migration enforces a terminal state and attempt bound", async () => {
  const migration = await (
    await import("node:fs/promises")
  ).readFile(
    new URL(
      "../services/control-api/migrations/0300_identity_offboarding_retry_policy.sql",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(migration, /FAILED_TERMINAL/u);
  assert.match(migration, /max_attempts integer NOT NULL DEFAULT 8/u);
  assert.match(migration, /attempts <= max_attempts/u);
});

test("identity membership serialization is shared by invitation inserts and offboarding", async () => {
  const migration = await (
    await import("node:fs/promises")
  ).readFile(
    new URL(
      "../services/control-api/migrations/0298_identity_membership_serialization.sql",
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
