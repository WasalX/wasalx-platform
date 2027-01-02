import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPair, SignJWT } from "jose";
import {
  authorizationUrl,
  createOidcTransaction,
  identityProviderClaim,
  isAccountAction,
  validOidcTransaction,
} from "../lib/oidc.ts";
import {
  companySignInAlias,
  companySignInWorkspace,
  emailDomain,
  signInDomain,
} from "../packages/core/src/company-sign-in.ts";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { AuthService } from "../services/control-api/dist/auth.service.js";
import { SignInRouteController } from "../services/control-api/dist/company-sign-in.controller.js";
import {
  IdentityProvidersService,
  providerMetadata,
} from "../services/control-api/dist/identity-providers.service.js";

const acme = "10000000-0000-4000-8000-000000000001";
const other = "20000000-0000-4000-8000-000000000002";
const alias = companySignInAlias(acme);
const issuer = "https://identity.example.test";
const document = {
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/keys`,
  token_endpoint_auth_methods_supported: ["client_secret_post"],
  code_challenge_methods_supported: ["S256"],
};

function setEnvironment(
  context: { after: (undo: () => void) => void },
  values: Record<string, string>,
) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = value;
    context.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("a provider name maps to one workspace and nothing else does", () => {
  assert.equal(companySignInWorkspace(alias), acme);
  for (const value of [undefined, "", acme, "google", `${alias}x`, `x${alias}`])
    assert.equal(companySignInWorkspace(value), null);
  assert.equal(identityProviderClaim({ identity_provider: alias }), alias);
  assert.equal(
    identityProviderClaim({ identity_provider: "google" }),
    undefined,
  );
  assert.equal(emailDomain("Agent@Acme.Example"), "acme.example");
  for (const value of [
    "acme",
    "acme .example",
    "https://acme.example",
    "-a.example",
    "a..example",
    "*.example",
    null,
  ])
    assert.equal(signInDomain(value), null);
});

test("provider configuration must be secure and publish the address it was asked for", () => {
  assert.equal(providerMetadata(`${issuer}/`, document)?.pkce, true);
  assert.equal(
    providerMetadata(issuer, {
      ...document,
      token_endpoint_auth_methods_supported: undefined,
    })?.clientAuthentication,
    "client_secret_basic",
  );
  for (const change of [
    { issuer: "https://elsewhere.example.test" },
    { issuer: `${issuer}/{tenantid}` },
    { token_endpoint: "http://identity.example.test/token" },
    {
      authorization_endpoint:
        "https://user:pass@identity.example.test/authorize",
    },
    { jwks_uri: undefined },
  ])
    assert.equal(providerMetadata(issuer, { ...document, ...change }), null);
  assert.equal(providerMetadata(issuer, null), null);
});

test("a provider admits only addresses at the workspace's verified domains", async () => {
  const mappers: { name: string }[] = [];
  let updated: unknown;
  const instances = new Map<
    string,
    { enabled: boolean; config: Record<string, string> }
  >();
  const service = new IdentityProvidersService({
    enabled: true,
    admin: async (method: string, path: string, body: never) => {
      if (path.endsWith("/mappers")) {
        if (method === "GET") return Response.json(mappers);
        mappers.push(body);
        return new Response(null, { status: 201 });
      }
      if (path.endsWith("/mappers/stale") && method === "PUT") {
        updated = body;
        return new Response(null, { status: 204 });
      }
      if (method === "GET") {
        const found = instances.get(alias);
        return found
          ? Response.json(found)
          : new Response(null, { status: 404 });
      }
      instances.set(alias, body);
      return new Response(null, { status: method === "POST" ? 201 : 204 });
    },
  } as never);
  const provider = {
    alias,
    name: "Acme",
    generation: "42",
    clientId: "wasalx",
    clientSecret: "synthetic-secret",
    metadata: providerMetadata(issuer, document)!,
    domains: [] as string[],
  };
  const admits = (email: string) => {
    const { enabled, config } = instances.get(alias)!;
    // Keycloak matches the whole claim value; `(?i)` is Java's inline flag.
    const pattern = config.claimFilterValue!;
    return (
      enabled &&
      new RegExp(`^(?:${pattern.replace("(?i)", "")})$`, "iu").test(email)
    );
  };
  await assert.rejects(service.save({ ...provider, clientSecret: undefined }));
  await service.save(provider);
  assert.equal(admits("agent@acme.example"), false);
  await service.setDomains(alias, ["acme.example", "acme-group.example"]);
  assert.equal(admits("Agent@ACME.example"), true);
  assert.equal(admits("agent@acme-group.example"), true);
  for (const email of [
    "agent@acmeXexample",
    "agent@sub.acme.example",
    "agent@acme.example.evil.example",
    "agent@evil.example@acme.example",
    "agent@evilacme.example",
  ])
    assert.equal(admits(email), false, email);
  // Without a new secret, the stored one stays.
  await service.save({
    ...provider,
    clientSecret: undefined,
    domains: ["acme.example"],
  });
  assert.equal(instances.get(alias)!.config.clientSecret, "**********");
  const binding = (value: string) => ({
    name: "company-binding",
    identityProviderAlias: alias,
    identityProviderMapper: "hardcoded-user-session-attribute-idp-mapper",
    config: {
      syncMode: "INHERIT",
      attribute: "company_binding",
      "attribute.value": value,
    },
  });
  const installed = mappers.filter((m) => m.name === "company-binding");
  assert.deepEqual(installed, [binding("oidc:42")]);
  Object.assign(installed[0]!, { id: "stale" });
  await service.save({ ...provider, generation: "43" });
  assert.deepEqual(updated, { id: "stale", ...binding("oidc:43") });
});

test("the control API enforces which sign-in opens which workspace", async (context) => {
  setEnvironment(context, {
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: "wasalx-control",
  });
  const open = async (
    tenantId: string,
    identityProvider: string | undefined,
    { required = false, email = "agent@acme.example" } = {},
  ) => {
    const service = new AuthService({
      rows: async () => [
        {
          user_id: "user-1",
          email,
          display_name: "Agent",
          role: "agent",
          active_mfa_required_roles: [],
          active_session_timeout_minutes: 60,
          company_sign_in_required: required,
        },
      ],
      companySignInProtocol: async (workspace: string, domain: string) =>
        workspace === acme && domain === "acme.example" ? "oidc" : null,
    } as never);
    Object.defineProperty(service, "verify", {
      value: async () => ({
        subject: "subject-1",
        authenticatedAt: Math.floor(Date.now() / 1_000),
        authenticationMethods: [],
        identityProvider,
        companyBinding: identityProvider && "oidc:42",
        email,
        emailVerified: true,
      }),
    });
    try {
      return (
        (await service.authenticate("token", tenantId)).identityProvider ??
        "own"
      );
    } catch (error) {
      return (error as { getResponse: () => { code?: string } }).getResponse()
        .code;
    }
  };
  assert.equal(await open(acme, undefined), "own");
  assert.equal(await open(acme, alias, { required: true }), alias);
  assert.equal(
    await open(acme, undefined, { required: true }),
    "COMPANY_SIGN_IN_REQUIRED",
  );
  assert.equal(await open(other, alias), alias);
  // Acme's provider cannot open another workspace for an address Acme does not own.
  assert.equal(
    await open(other, alias, { email: "agent@elsewhere.example" }),
    "OWN_SIGN_IN_REQUIRED",
  );
  assert.equal(
    await open(other, alias, { required: true }),
    "COMPANY_SIGN_IN_REQUIRED",
  );
});

test("company admission binds the verified token, broker and account before granting access", async (context) => {
  setEnvironment(context, {
    OIDC_ISSUER: issuer,
    OIDC_AUDIENCE: "wasalx-control",
  });
  const now = 1_800_000_000;
  context.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const email = "agent@acme.example";
  const membership = {
    user_id: "user-1",
    email,
    display_name: "Agent",
    role: "agent",
    active_mfa_required_roles: ["agent"],
    active_session_timeout_minutes: 60,
    company_sign_in_required: true,
    tenant_id: acme,
    tenant_name: "Acme",
    tenant_slug: "acme",
    membership_role: "agent",
    tenant_state: "ACTIVE",
    boundary_valid: true,
    mfa_required_roles: ["agent"],
    session_timeout_minutes: 60,
  };
  let owner: string | null = acme;
  const provider = { protocol: "saml", generation: "42" };
  const service = new AuthService(
    Object.assign(Object.create(DatabaseService.prototype), {
      resolveOidcMemberships: async () => [membership],
      companySignInRequired: async () => [acme],
      rows: async (id: string, _sql: string, [, domain, at]: unknown[]) => {
        if (at === undefined) return [membership];
        return id === owner && domain === "acme.example" && at === now
          ? [provider]
          : [];
      },
    }),
  );
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  Object.defineProperty(service, "jwks", { value: async () => publicKey });
  const signedIn = (email: string, changes = {}) =>
    new SignJWT({
      sub: "subject-1",
      auth_time: now,
      amr: ["mfa"],
      email,
      email_verified: true,
      identity_provider: alias,
      broker_identity: "saml:" + email,
      company_binding: "saml:42",
      ...changes,
    })
      .setIssuer(issuer)
      .setAudience("wasalx-control")
      .setExpirationTime(now + 60)
      .setProtectedHeader({ alg: "ES256" })
      .sign(privateKey);
  let token = await signedIn("Agent@ACME.example");
  const open = () => service.authenticate(token, acme);
  const discover = () => service.discover(token);
  const accept = () => service.authenticateInvitationIdentity(token);
  assert.equal((await open()).email, email);
  const { discovery } = await discover();
  assert.deepEqual(
    discovery.tenants.map(({ id, signIn }) => [id, signIn]),
    [[acme, undefined]],
  );
  assert.equal((await accept()).email, email);
  const denied = async () => {
    for (const request of [open, discover, accept])
      await assert.rejects(request(), { status: 403 });
  };
  await context.test("SAML rejects prior OIDC tokens", async () => {
    token = await signedIn(email, { company_binding: "oidc:42" });
    await denied();
  });
  await context.test("OIDC accepts saml: usernames", async () => {
    provider.protocol = "oidc";
    token = await signedIn(email, {
      broker_identity: "saml:staff-42",
      company_binding: "oidc:42",
    });
    assert.equal((await open()).email, email);
    assert.equal((await discover()).discovery.tenants.length, 1);
    assert.equal((await accept()).email, email);
    provider.generation = "43";
    await denied();
  });
  Object.assign(provider, { protocol: "saml", generation: "42" });
  for (const address of [
    "agent@pending.example",
    "agent@unrelated.example",
    "agent@bad.example@acme.example",
  ]) {
    membership.email = address;
    token = await signedIn(address);
    await denied();
  }
  membership.email = email;
  for (const change of [
    { identity_provider: companySignInAlias(other) },
    { identity_provider: alias + "x" },
    { broker_identity: "saml:agent@pending.example" },
    { broker_identity: undefined },
    { company_binding: undefined },
    { email: "agent@pending.example" },
  ]) {
    token = await signedIn(email, change);
    await denied();
  }
  for (const change of [{ email_verified: false }, { email: undefined }]) {
    token = await signedIn(email, change);
    await assert.rejects(open(), { status: 403 });
    await assert.rejects(discover(), { status: 403 });
    await assert.rejects(accept(), { status: 401 });
  }
  token = await signedIn(email);
  membership.email = "different@acme.example";
  await assert.rejects(open(), { status: 403 });
  await assert.rejects(discover(), { status: 403 });
  membership.email = email;
  for (owner of [null, other]) await denied();
  owner = acme;
  token = await signedIn(email, { amr: ["pwd"] });
  await assert.rejects(open(), /Multi-factor authentication/u);
  await assert.rejects(accept(), /Recent multi-factor authentication/u);
  token = await signedIn(email, {
    identity_provider: undefined,
    broker_identity: undefined,
    company_binding: undefined,
  });
  assert.deepEqual(
    (await discover()).discovery.tenants.map(({ signIn }) => signIn),
    ["company"],
  );
  assert.equal((await accept()).email, email);
});

test("a work address leads to its company, and an unknown one tells nothing more", async () => {
  const controller = new SignInRouteController({
    companySignInWorkspace: async (domain: string) =>
      domain === "acme.example" ? acme : null,
  } as never);
  assert.deepEqual(
    await controller.company({ email: " Agent@Acme.example " }),
    { provider: alias },
  );
  assert.deepEqual(
    await controller.company({ email: "agent@elsewhere.example" }),
    { provider: null },
  );
  await assert.rejects(controller.company({ email: "not-an-address" }), {
    status: 400,
  });
});

test("the portal asks for the company sign-in and keeps it through a second step", async (context) => {
  setEnvironment(context, {
    OIDC_ISSUER: issuer,
    OIDC_CLIENT_ID: "wasalx-portal",
    OIDC_REDIRECT_URI: "https://portal.example.test/auth/callback",
    OIDC_AUTHORIZATION_ENDPOINT: `${issuer}/authorize`,
    OIDC_TOKEN_ENDPOINT: `${issuer}/token`,
    OIDC_JWKS_URI: `${issuer}/keys`,
    OIDC_END_SESSION_ENDPOINT: `${issuer}/logout`,
    OIDC_PRIVILEGED_ACR_VALUES: "urn:wasalx:loa:2",
    CONTROL_API_URL: "https://control.example.test",
    PORTAL_PUBLIC_ORIGIN: "https://portal.example.test",
  });
  const parameters = async (
    input: Parameters<typeof createOidcTransaction>[0],
  ) => {
    const { transaction, challenge } = await createOidcTransaction(input);
    assert.equal(validOidcTransaction(transaction), true);
    const { searchParams } = authorizationUrl(transaction, challenge);
    return ["kc_idp_hint", "prompt", "acr_values"].map((name) =>
      searchParams.get(name),
    );
  };
  assert.deepEqual(await parameters({}), [null, null, null]);
  assert.deepEqual(await parameters({ provider: alias }), [
    alias,
    "login",
    null,
  ]);
  assert.deepEqual(
    await parameters({ provider: alias, stepUp: "privileged" }),
    [alias, "login", "urn:wasalx:loa:2"],
  );
  assert.deepEqual(
    await parameters({ provider: alias, stepUp: "required_mfa" }),
    [alias, null, "urn:wasalx:loa:2"],
  );
  // Changing a password or an authenticator never rides on an open session alone.
  const action = async (input: Parameters<typeof createOidcTransaction>[0]) => {
    const { transaction, challenge } = await createOidcTransaction(input);
    assert.equal(validOidcTransaction(transaction), true);
    const { searchParams } = authorizationUrl(transaction, challenge);
    return ["kc_action", "prompt", "acr_values"].map((name) =>
      searchParams.get(name),
    );
  };
  assert.deepEqual(await action({ action: "password" }), [
    "UPDATE_PASSWORD",
    "login",
    null,
  ]);
  assert.deepEqual(
    await action({ action: "authenticator", stepUp: "privileged" }),
    ["CONFIGURE_TOTP", "login", "urn:wasalx:loa:2"],
  );
  assert.equal(isAccountAction("delete_account"), false);
  assert.equal(isAccountAction("toString"), false);
  const { transaction } = await createOidcTransaction({ provider: alias });
  assert.equal(
    validOidcTransaction({ ...transaction, provider: "google" }),
    false,
  );
});
