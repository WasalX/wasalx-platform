import assert from "node:assert/strict";
import test from "node:test";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";
import { IdentityOffboardingService } from "../services/control-api/dist/identity-offboarding.service.js";

const subject = "synthetic-person";
const authority = "751a8619-d59e-423a-b1a0-0e10dd44f904";
const loss = { active: false, revision: "1", authority, logout_required: true };
const restored = { ...loss, active: true, revision: "2" };

for (const during of [true, false]) {
  test(`restoration ${during ? "during" : "after"} final disable converges and rejects superseded claims`, async () => {
    let current = loss;
    const calls = [];
    const database = {
      claimIdentityOffboarding: async () => [
        { subject, claim_token: current.revision },
      ],
      hasActiveMembership: async () => current.active,
      cancelIdentityOffboarding: async () => calls.push("cancelled"),
      withIdentityOffboarding: async (_, token, apply) =>
        token === current.revision && apply(current),
      completeIdentityOffboarding: async (_, token, outcome) => {
        if (token !== current.revision) return false;
        calls.push(outcome);
        return true;
      },
    };
    const accounts = new IdentityAccountsService();
    accounts.admin = async (method, path, body) => {
      calls.push([method, path, body?.revision]);
      if (method === "GET")
        return Response.json({ id: subject, enabled: true });
      if (method === "POST") return new Response(null, { status: 204 });
      if (during && !body.active) current = restored;
      if (path.startsWith("/users/"))
        return new Response(null, { status: 204 });
      return Response.json({
        revision: body.revision,
        state: body.active ? "RESTORED" : "DISABLED",
      });
    };
    const worker = new IdentityOffboardingService(database, accounts);
    await worker.tick();
    current = { ...restored, logout_required: during };
    await worker.tick();
    assert.deepEqual(calls, [
      ["PUT", "/wasalx-membership/synthetic-person", "1"],
      ["POST", "/users/synthetic-person/logout", undefined],
      ...(during
        ? [["POST", "/users/synthetic-person/logout", undefined]]
        : ["DISABLED"]),
      ["PUT", "/wasalx-membership/synthetic-person", "2"],
      "RESTORED",
    ]);
  });
}

test("a claim lost before dispatch cannot touch the identity provider", async () => {
  let writes = 0;
  await new IdentityOffboardingService(
    {
      claimIdentityOffboarding: async () => [
        { subject, claim_token: "expired" },
      ],
      hasActiveMembership: async () => false,
      withIdentityOffboarding: async () => false,
    },
    { offboard: async () => writes++ },
  ).tick();
  assert.equal(writes, 0);
});

test("an unavailable or mismatched restore receipt cannot trigger a generic user enable", async () => {
  for (const response of [
    new Response(null, { status: 404 }),
    Response.json({ state: "RESTORED", revision: "1" }),
    Response.json({ state: "DISABLED", revision: "2" }),
  ]) {
    const accounts = new IdentityAccountsService();
    const calls = [];
    accounts.admin = async (method, path, body) => {
      calls.push([method, path, body]);
      return response;
    };
    await assert.rejects(
      accounts.offboard(subject, { ...restored, logout_required: false }),
    );
    assert.deepEqual(calls, [
      [
        "PUT",
        "/wasalx-membership/synthetic-person",
        { authority, revision: "2", active: true },
      ],
    ]);
  }
});

test("a failed logout blocks restoration and a failed disable still ends sessions", async () => {
  for (const intent of [loss, restored]) {
    const accounts = new IdentityAccountsService();
    const methods = [];
    accounts.admin = async (method) => {
      methods.push(method);
      return new Response(null, { status: 503 });
    };
    await assert.rejects(accounts.offboard(subject, intent));
    assert.deepEqual(methods, intent.active ? ["POST"] : ["PUT", "POST"]);
  }
});

test("account setup and renaming cannot replay an independent enable flag", async () => {
  const accounts = new IdentityAccountsService();
  const writes = [];
  accounts.admin = async (method, path, body) => {
    if (method === "GET")
      return Response.json([
        {
          id: subject,
          enabled: false,
          requiredActions: ["UPDATE_PASSWORD"],
        },
      ]);
    writes.push({ path, body });
    return new Response(null, { status: 204 });
  };
  assert.equal(
    await accounts.create({ email: "reserve@example.test" }),
    "exists",
  );
  await accounts.rename(subject, "Synthetic Name");
  assert.deepEqual(writes, [
    {
      path: "/users/synthetic-person",
      body: { firstName: "Synthetic", lastName: "Name" },
    },
  ]);
});
