import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { companySignInAlias } from "../packages/core/src/company-sign-in.ts";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { CompanySignInController } from "../services/control-api/dist/company-sign-in.controller.js";

const issuer = "https://identity.example.test";
const metadata = (address) => ({
  issuer: address,
  authorizationEndpoint: `${address}/authorize`,
  tokenEndpoint: `${address}/token`,
  jwksUri: `${address}/keys`,
  clientAuthentication: "client_secret_post",
  pkce: true,
});

/** Company sign-in settings, their isolation and who they apply to. Everything rolls back. */
export async function verifyCompanySignIn(adminUrl) {
  const client = new Client({ connectionString: adminUrl });
  await client.connect();
  /** Runs as the control API does, and undoes a refused change like its transaction would. */
  const withTenant = async (tenantId, operation) => {
    await client.query("SAVEPOINT request");
    try {
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
      await client.query("SET LOCAL ROLE wasalx_app");
      const result = await operation(client);
      await client.query("RESET ROLE");
      return result;
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT request");
      throw error;
    }
  };
  const asApp = (sql, values) =>
    withTenant("", async () => (await client.query(sql, values)).rows);

  const workspace = async (name) => {
    const tenantId = randomUUID();
    const userId = randomUUID();
    await client.query("RESET ROLE");
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$2,'ACTIVE')",
      [tenantId, name],
    );
    await client.query(
      "INSERT INTO tenant_settings (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    await member(tenantId, userId, `owner@${name}.example`, "tenant_owner");
    const request = {
      id: `${name}-request`,
      principal: {
        subject: userId,
        userId,
        tenantId,
        email: `owner@${name}.example`,
        displayName: "Synthetic Owner",
        role: "tenant_owner",
        authenticatedAt: Math.floor(Date.now() / 1000),
        authenticationMethods: ["pwd", "mfa"],
        authenticationContext: "urn:wasalx:loa:2",
      },
    };
    return { tenantId, request, alias: companySignInAlias(tenantId) };
  };
  const member = async (tenantId, userId, email, role) => {
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1::uuid,$1::uuid::text,$2,'Synthetic Person')",
      [userId, email],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,$3,'ACTIVE')",
      [tenantId, userId, role],
    );
  };
  const refused = (promise, code) =>
    assert.rejects(promise, (error) => {
      assert.equal(error.getResponse?.().code, code, error.message);
      return true;
    });

  const calls = [];
  let published = false;
  const record =
    (name) =>
    async (...values) =>
      void calls.push([name, ...values]);
  const controller = new CompanySignInController(
    { withTenant },
    {
      enabled: true,
      discover: async (address) =>
        address.includes("missing") ? null : metadata(address),
      save: record("save"),
      setDomains: record("setDomains"),
      remove: record("remove"),
    },
    { published: async () => published },
  );
  const input = (change = {}) => ({
    name: "Acme",
    issuer,
    clientId: "wasalx",
    clientSecret: "synthetic-company-client-secret",
    expectedVersion: 0,
    ...change,
  });

  try {
    await client.query("BEGIN");
    const acme = await workspace("acme");
    const other = await workspace("other");

    // Only an owner with a recent two-step sign-in changes it, and a refusal reaches nothing.
    const principal = acme.request.principal;
    await assert.rejects(
      controller.save(
        { ...acme.request, principal: { ...principal, role: "tenant_admin" } },
        input(),
      ),
      /Only a workspace owner/u,
    );
    for (const stale of [
      { authenticatedAt: principal.authenticatedAt - 86_400 },
      { authenticationMethods: [], authenticationContext: "1" },
    ])
      await assert.rejects(
        controller.save(
          { ...acme.request, principal: { ...principal, ...stale } },
          input(),
        ),
        (error) => error.getStatus() === 403 || error.getStatus() === 401,
      );
    for (const address of [
      "http://identity.example.test",
      "https://fixture:placeholder@identity.example.test",
      "https://identity.example.test/?query",
      "https://missing.example.test",
    ])
      await refused(
        controller.save(acme.request, input({ issuer: address })),
        "COMPANY_SIGN_IN_ADDRESS_INVALID",
      );
    await refused(
      controller.save(acme.request, input({ clientSecret: "" })),
      "COMPANY_SIGN_IN_SECRET_REQUIRED",
    );
    assert.deepEqual(calls, []);

    let view = await controller.save(acme.request, input());
    assert.equal(view.provider.version, 1);
    assert.ok(view.callback_url.endsWith(`/broker/${acme.alias}/endpoint`));
    assert.equal(JSON.stringify(view).includes("client-secret"), false);
    const [saved] = calls.splice(0);
    assert.deepEqual(
      [saved[0], saved[1].alias, saved[1].domains],
      ["save", acme.alias, []],
    );
    await refused(
      controller.save(acme.request, input()),
      "COMPANY_SIGN_IN_CHANGED",
    );

    // A domain counts only once its DNS record is published, and for one workspace.
    view = await controller.addDomain(acme.request, { domain: "Acme.Example" });
    assert.deepEqual(
      [view.domains[0].domain, view.domains[0].verified],
      ["acme.example", false],
    );
    assert.equal(view.domains[0].record_name, "_wasalx.acme.example");
    const servedBy = async (domain) =>
      (
        await asApp("SELECT app.company_sign_in_workspace($1) AS id", [domain])
      )[0].id;
    let binding = `oidc:${saved[1].generation}`;
    const protocol = (tenantId, at = principal.authenticatedAt) =>
      DatabaseService.prototype.companySignInProtocol.call(
        {
          rows: (id, sql, params) =>
            withTenant(id, async () => (await client.query(sql, params)).rows),
        },
        tenantId,
        "acme.example",
        at,
        binding,
      );
    assert.equal(await protocol(acme.tenantId), null);
    await refused(
      controller.checkDomain(acme.request, "acme.example"),
      "SIGN_IN_DOMAIN_NOT_PROVED",
    );
    assert.equal(await servedBy("acme.example"), null);
    published = true;
    view = await controller.checkDomain(acme.request, "acme.example");
    assert.equal(view.domains[0].verified, true);
    assert.deepEqual(calls.splice(0), [
      ["setDomains", acme.alias, ["acme.example"]],
    ]);
    assert.equal(await servedBy("ACME.example"), acme.tenantId);
    assert.equal(await protocol(acme.tenantId), "oidc");
    assert.equal(await protocol(acme.tenantId, 1), null);
    assert.equal(await protocol(other.tenantId), null);

    await controller.addDomain(other.request, { domain: "acme.example" });
    await refused(
      controller.checkDomain(other.request, "acme.example"),
      "SIGN_IN_DOMAIN_TAKEN",
    );
    view = await controller.read(other.request);
    assert.equal(view.provider, null);
    assert.deepEqual(
      view.domains.map(({ verified }) => verified),
      [false],
    );
    await assert.rejects(
      withTenant(other.tenantId, () =>
        client.query(
          "INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,created_by) VALUES ($1,'x.example',repeat('a',32),$2)",
          [acme.tenantId, principal.userId],
        ),
      ),
      (error) => error.code === "42501",
    );

    // Requiring it needs a session that came through it. Owners and outside addresses stay exempt.
    await refused(
      controller.setRequired(acme.request, {
        required: true,
        expectedVersion: 1,
      }),
      "COMPANY_SIGN_IN_NOT_TESTED",
    );
    const throughCompany = {
      ...acme.request,
      principal: { ...principal, identityProvider: acme.alias },
    };
    view = await controller.setRequired(throughCompany, {
      required: true,
      expectedVersion: 1,
    });
    assert.equal(view.provider.required, true);
    const staff = randomUUID();
    const guest = randomUUID();
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      acme.tenantId,
    ]);
    await member(acme.tenantId, staff, "Agent@Acme.example", "agent");
    await member(acme.tenantId, guest, "guest@elsewhere.example", "agent");
    const requiredFor = async (subject) =>
      (
        await asApp(
          "SELECT app.company_sign_in_required($1,ARRAY[$2,$3]::uuid[]) AS id",
          [subject, acme.tenantId, other.tenantId],
        )
      ).map(({ id }) => id);
    assert.deepEqual(await requiredFor(staff), [acme.tenantId]);
    assert.deepEqual(await requiredFor(guest), []);
    assert.deepEqual(await requiredFor(principal.userId), []);

    // Another provider does not inherit the proof, the links or the stored secret of the old one.
    const moved = "https://new.example.test";
    await refused(
      controller.save(
        acme.request,
        input({ issuer: moved, clientSecret: "", expectedVersion: 2 }),
      ),
      "COMPANY_SIGN_IN_SECRET_REQUIRED",
    );
    view = await controller.save(
      acme.request,
      input({ issuer: moved, expectedVersion: 2 }),
    );
    assert.equal(view.provider.required, false);
    const replacement = `oidc:${calls[1][1].generation}`;
    assert.notEqual(replacement, binding);
    const after = Math.ceil(Number(calls[1][1].generation));
    assert.equal(await protocol(acme.tenantId, after), null);
    binding = replacement;
    assert.equal(await protocol(acme.tenantId, after), "oidc");
    assert.deepEqual(
      calls.splice(0).map(([name]) => name),
      ["remove", "save"],
    );

    view = await controller.removeDomain(acme.request, "acme.example");
    assert.deepEqual(view.domains, []);
    assert.deepEqual(calls.splice(0), [["setDomains", acme.alias, []]]);
    assert.equal(await protocol(acme.tenantId, after), null);
    assert.equal(await servedBy("acme.example"), null);
    view = await controller.remove(acme.request);
    assert.equal(view.provider, null);
    assert.deepEqual(calls.splice(0), [["remove", acme.alias]]);

    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      acme.tenantId,
    ]);
    const { rows: audits } = await client.query(
      "SELECT action,new_value::text AS value FROM audit_events WHERE tenant_id=$1 AND action LIKE 'settings.%sign_in%'",
      [acme.tenantId],
    );
    assert.deepEqual(audits.map(({ action }) => action).sort(), [
      "settings.company_sign_in_removed",
      "settings.company_sign_in_required",
      "settings.company_sign_in_saved",
      "settings.company_sign_in_saved",
      "settings.sign_in_domain_added",
      "settings.sign_in_domain_removed",
      "settings.sign_in_domain_verified",
    ]);
    assert.ok(audits.every(({ value }) => !value?.includes("client-secret")));

    // Saved two-step and session rules apply at once.
    const { rows } = await client.query(
      `UPDATE tenant_settings SET mfa_required_roles=ARRAY['agent'],session_timeout_minutes=60
        WHERE tenant_id=$1 RETURNING active_mfa_required_roles,active_session_timeout_minutes`,
      [acme.tenantId],
    );
    assert.deepEqual(rows[0].active_mfa_required_roles, ["agent"]);
    assert.equal(Number(rows[0].active_session_timeout_minutes), 60);
  } finally {
    await client.query("ROLLBACK");
    await client.end();
  }
}
