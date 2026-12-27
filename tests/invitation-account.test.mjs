import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import {
  accountPasswordProblem,
  personNameProblem,
} from "../packages/core/src/operator-field-rules.ts";
import { AppModule } from "../services/control-api/dist/app.module.js";
import { MODULE_METADATA } from "../services/control-api/node_modules/@nestjs/common/constants.js";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";
import { InvitationAccountController } from "../services/control-api/dist/invitation-account.controller.js";

const token = "A".repeat(43);
const tokenHash = createHash("sha256").update(token).digest("hex");
const email = "invitee@example.test";
const person = {
  token,
  firstName: " Synthetic ",
  lastName: "Invitee",
  password: "Synthetic-Pass-1",
};

test("the control API serves the invitation account routes", () => {
  assert.ok(
    Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, AppModule).includes(
      InvitationAccountController,
    ),
  );
});

test("the password rule matches the staff realm's password policy", async () => {
  const realm = JSON.parse(
    await readFile("infra/docker/full/keycloak/wasalx-realm.json", "utf8"),
  );
  assert.equal(
    realm.passwordPolicy,
    "length(12) and digits(1) and lowerCase(1) and upperCase(1) and specialChars(1) and notUsername(undefined)",
  );
  assert.equal(accountPasswordProblem("Synthetic-1x"), null);
  assert.equal(accountPasswordProblem("Synthetic-1"), "short");
  for (const weak of [
    "synthetic-pass-1",
    "SYNTHETIC-PASS-1",
    "Synthetic-Pass-x",
    "SyntheticPass11",
  ]) {
    assert.equal(accountPasswordProblem(weak), "format", weak);
  }
  assert.equal(accountPasswordProblem(undefined), "required");
  assert.equal(personNameProblem("نورة"), null);
  assert.equal(personNameProblem("  "), "required");
  assert.equal(personNameProblem("<b>"), "format");
});

test("an account is created verified, with two-step sign-in still to enroll", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  assert.equal(accounts.enabled, true);
  assert.equal(await accounts.state(email), "none");
  assert.equal(
    await accounts.create({
      email,
      firstName: "Synthetic",
      lastName: "Invitee",
      password: person.password,
    }),
    "created",
  );
  const [{ id, ...created }] = identity.created;
  assert.ok(id);
  assert.deepEqual(
    [created],
    [
      {
        username: email,
        email,
        emailVerified: true,
        enabled: true,
        firstName: "Synthetic",
        lastName: "Invitee",
        requiredActions: ["CONFIGURE_TOTP"],
        credentials: [
          { type: "password", value: person.password, temporary: false },
        ],
      },
    ],
  );
  assert.equal(await accounts.state(email), "ready");
  assert.equal(identity.tokens, 1, "the access token is reused");
  assert.equal(
    await accounts.create({ email, password: person.password }),
    "exists",
  );
});

test("a workspace owner's reserved account keeps its ID and is set up only once", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  const id = await accounts.reserve(email, "Synthetic Workspace Owner");
  assert.equal(await accounts.reserve(email, "Someone Else"), id);
  assert.equal(identity.created.length, 1);
  assert.equal(await accounts.state(email), "reserved");
  const { emailVerified, credentials, firstName, lastName } =
    identity.created[0];
  assert.deepEqual(
    { emailVerified, credentials, firstName, lastName },
    {
      emailVerified: false,
      credentials: undefined,
      firstName: "Synthetic",
      lastName: "Workspace Owner",
    },
  );
  const setUp = {
    email,
    firstName: "Synthetic",
    lastName: "Owner",
    password: person.password,
  };
  assert.equal(await accounts.create(setUp), "created");
  assert.equal(identity.created.length, 1);
  assert.equal(identity.created[0].id, id);
  assert.equal(identity.created[0].emailVerified, true);
  assert.deepEqual(identity.created[0].requiredActions, ["CONFIGURE_TOTP"]);
  assert.equal(await accounts.state(email), "ready");
  assert.equal(await accounts.create(setUp), "exists");
});

test("a revoked access token is replaced once, and other failures are reported as unavailable", async (t) => {
  const identity = await identityProvider(t);
  const accounts = new IdentityAccountsService();
  await accounts.state(email);
  identity.revoke();
  assert.equal(await accounts.state(email), "none");
  assert.equal(identity.tokens, 2);
  identity.reject = {
    status: 400,
    body: { error: "invalidPasswordMinLengthMessage" },
  };
  assert.equal(
    await accounts.create({ email, password: "x" }),
    "password_rejected",
  );
  for (const reject of [
    { status: 400, body: { errorMessage: "other" } },
    { status: 403, body: {} },
    { status: 500, body: {} },
  ]) {
    identity.reject = reject;
    await assert.rejects(
      accounts.create({ email, password: "x" }),
      (error) =>
        error.getStatus() === 503 &&
        error.getResponse().code === "IDENTITY_PROVIDER_UNAVAILABLE",
    );
  }
});

test("preview asks for an account only when the invited address has none", async () => {
  const preview = {
    invited_email: email,
    invited_name: null,
    tenant_name: "Synthetic workspace",
  };
  const open = (accounts, row = preview, company = null) =>
    new InvitationAccountController(
      {
        previewTenantInvitation: async (hash) => {
          assert.equal(hash, tokenHash);
          return row;
        },
        companySignInWorkspace: async (domain) => {
          assert.equal(domain, email.split("@")[1]);
          return company;
        },
      },
      accounts,
    ).preview({ token });
  const next = async (accounts) => (await open(accounts)).next;
  assert.equal(
    await next({ enabled: true, state: async () => "none" }),
    "create_account",
  );
  assert.equal(
    await next({ enabled: true, state: async () => "reserved" }),
    "create_account",
  );
  assert.equal(
    await next({ enabled: true, state: async () => "ready" }),
    "sign_in",
  );
  assert.equal(
    await next({
      enabled: false,
      state: () => assert.fail("must not look accounts up"),
    }),
    "sign_in",
  );
  // A company that signs its people in needs no password here, so there is no account to create.
  const company = "10000000-0000-4000-8000-000000000001";
  const { next: step, provider } = await open(
    { enabled: true, state: () => assert.fail("must not look accounts up") },
    preview,
    company,
  );
  assert.deepEqual([step, provider], ["sign_in", `ws-${company}`]);
  await assert.rejects(
    open({ enabled: true }, null),
    (error) => error.getStatus() === 410,
  );
});

test("creating an account takes the address from the invitation and refuses bad input first", async () => {
  const created = [];
  let outcome = "created";
  const controller = new InvitationAccountController(
    {
      withInvitationAccount: (hash, create) => {
        assert.equal(hash, tokenHash);
        return create(email);
      },
    },
    {
      enabled: true,
      create: async (account) => {
        created.push(account);
        return outcome;
      },
    },
  );
  assert.deepEqual(
    await controller.createAccount({ ...person, email: "other@example.test" }),
    { email },
  );
  assert.deepEqual(created, [
    {
      email,
      firstName: "Synthetic",
      lastName: "Invitee",
      password: person.password,
    },
  ]);
  const refused = (body, status, code) =>
    assert.rejects(
      controller.createAccount(body),
      (error) =>
        error.getStatus() === status && error.getResponse().code === code,
    );
  await refused({ ...person, token: "short" }, 400, "INVITATION_TOKEN_INVALID");
  await refused({ ...person, lastName: "" }, 400, "ACCOUNT_NAME_INVALID");
  await refused(
    { ...person, password: "weak" },
    400,
    "ACCOUNT_PASSWORD_INVALID",
  );
  assert.equal(created.length, 1);
  outcome = "password_rejected";
  await refused(person, 400, "ACCOUNT_PASSWORD_INVALID");
  outcome = "exists";
  await refused(person, 409, "ACCOUNT_EXISTS");

  const expired = new InvitationAccountController(
    {
      withInvitationAccount: async () => {
        throw Object.assign(new Error("gone"), { code: "P0002" });
      },
    },
    { enabled: true },
  );
  await assert.rejects(
    expired.createAccount(person),
    (error) => error.getStatus() === 410,
  );
});

/** A stand-in for the token endpoint and the users collection of the admin API. */
async function identityProvider(t) {
  const state = {
    tokens: 0,
    created: [],
    reject: undefined,
    valid: 1,
    revoke: () => {
      state.valid += 1;
    },
  };
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const url = new URL(request.url, "http://localhost");
    const reply = (status, value) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(value === undefined ? "" : JSON.stringify(value));
    };
    if (url.pathname === "/realms/staff/protocol/openid-connect/token") {
      assert.equal(
        new URLSearchParams(body).get("client_secret"),
        "synthetic-provisioner-secret",
      );
      state.tokens += 1;
      return reply(200, {
        access_token: `token-${state.valid}`,
        expires_in: 300,
      });
    }
    assert.match(
      url.pathname,
      /^\/admin\/realms\/staff\/users(?:\/user-\d+)?$/u,
    );
    if (request.headers.authorization !== `Bearer token-${state.valid}`)
      return reply(401, {});
    if (request.method === "GET") {
      assert.equal(url.searchParams.get("exact"), "true");
      const field = url.searchParams.has("email") ? "email" : "username";
      return reply(
        200,
        state.created.filter(
          (user) => user[field] === url.searchParams.get(field),
        ),
      );
    }
    if (state.reject) return reply(state.reject.status, state.reject.body);
    const account = JSON.parse(body);
    if (request.method === "PUT") {
      const user = state.created.find(({ id }) =>
        url.pathname.endsWith(`/users/${id}`),
      );
      assert.ok(user);
      Object.assign(user, account);
      return reply(204);
    }
    if (state.created.some((user) => user.email === account.email))
      return reply(409, {});
    state.created.push({ id: `user-${state.created.length + 1}`, ...account });
    return reply(201);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = { ...process.env };
  process.env.OIDC_JWKS_URI = `http://127.0.0.1:${server.address().port}/realms/staff/protocol/openid-connect/certs`;
  process.env.IDENTITY_PROVISIONER_CLIENT_SECRET =
    "synthetic-provisioner-secret";
  t.after(async () => {
    for (const name of [
      "OIDC_JWKS_URI",
      "IDENTITY_PROVISIONER_CLIENT_SECRET",
    ]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
    await new Promise((resolve) => server.close(resolve));
  });
  return state;
}
