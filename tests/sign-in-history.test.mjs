import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { companySignInAlias } from "@wasalx/core/company-sign-in";
import { IdentityAccountsService } from "../services/control-api/dist/identity-accounts.service.js";
import { SignInHistoryService } from "../services/control-api/dist/sign-in-history.service.js";
import { listCursor } from "../services/control-api/dist/list-pagination.js";
import { OwnAccountController } from "../services/control-api/dist/own-account.controller.js";

const time = Date.parse("2026-01-02T03:04:05Z");
const at = new Date(time).toISOString();
const clientId = "synthetic-portal";
const userId = randomUUID();
const sessionId = randomUUID();
const login = {
  id: randomUUID(),
  type: "LOGIN",
  time,
  userId,
  sessionId,
  clientId,
  ipAddress: "192.0.2.5",
  details: {
    username: "private@example.test",
    redirect_uri: "https://example.test/private",
  },
};

function source(t, read) {
  const previous = process.env.OIDC_CLIENT_ID;
  process.env.OIDC_CLIENT_ID = clientId;
  t.after(() => {
    if (previous === undefined) delete process.env.OIDC_CLIENT_ID;
    else process.env.OIDC_CLIENT_ID = previous;
  });
  t.mock.timers.enable({ apis: ["Date"], now: time });
  const accounts = new IdentityAccountsService();
  accounts.admin = async (method, path) => {
    assert.equal(method, "GET");
    const url = new URL(path, "https://example.test");
    assert.equal(url.pathname, "/events");
    return Response.json(read(url.searchParams));
  };
  return accounts;
}

test("the staff realm contributes only confirmed, minimal login and credential events", async (t) => {
  const password = { id: randomUUID(), userId, time, type: "UPDATE_PASSWORD" };
  const otp = { id: randomUUID(), userId, time, type: "UPDATE_TOTP" };
  const accounts = source(t, (params) => {
    assert.deepEqual(params.getAll("type").sort(), [
      "LOGIN",
      "UPDATE_PASSWORD",
      "UPDATE_TOTP",
    ]);
    assert.equal(params.get("direction"), "asc");
    assert.equal(params.get("first"), "4");
    assert.equal(params.get("dateFrom"), "1");
    return [login, password, otp];
  });
  assert.deepEqual(await accounts.changes(1, 4), {
    read: 3,
    changes: [
      { id: login.id, subject: userId, kind: "signed_in", at, tenantId: null },
      { id: password.id, subject: userId, kind: "password_changed", at },
      { id: otp.id, subject: userId, kind: "authenticator_added", at },
    ],
  });
});

test("invalid events cannot forge a login, leak details, advance the watermark or stall later pages", async (t) => {
  const invalid = [
    { type: "LOGIN_ERROR" },
    { error: "access_denied" },
    { error: "" },
    { type: "CODE_TO_TOKEN" },
    { type: "REFRESH_TOKEN" },
    { type: "constructor" },
    { userId: null },
    { userId: " " },
    { userId: "subject\0" },
    { userId: 4 },
    { id: undefined },
    { id: "private@example.test" },
    { time: String(time) },
    { time: null },
    { time: 0 },
    { time: -1 },
    { time: time + 1 },
    { sessionId: undefined },
    { sessionId: "" },
    { clientId: "foreign-client" },
    { clientId: "wasalx-" + randomUUID().replaceAll("-", "") },
    { details: { identity_provider: "unknown" } },
    { details: { identity_provider_identity: "private" } },
    { details: { impersonator: userId } },
    { details: [] },
  ].map((fields) => ({ ...login, ...fields }));
  invalid.push(null);
  const offsets = [];
  const accounts = source(t, (params) => {
    const first = Number(params.get("first"));
    offsets.push(first);
    return first === 0 ? invalid : first === invalid.length ? [login] : [];
  });
  const recorded = [];
  await new SignInHistoryService(
    {
      signInHistoryRecordedThrough: async () => undefined,
      recordSignInChanges: async (changes) => recorded.push(changes),
    },
    accounts,
  ).record();
  assert.deepEqual(offsets, [0, invalid.length, invalid.length + 1]);
  assert.deepEqual(recorded, [
    [{ id: login.id, subject: userId, kind: "signed_in", at, tenantId: null }],
  ]);
});

test("a brokered login carries only its verified workspace scope", async (t) => {
  const tenantId = randomUUID();
  const accounts = source(t, () => [
    {
      ...login,
      details: {
        identity_provider: companySignInAlias(tenantId),
        identity_provider_identity: "private",
      },
    },
  ]);
  assert.deepEqual((await accounts.changes(0, 0)).changes, [
    { id: login.id, subject: userId, kind: "signed_in", at, tenantId },
  ]);
});

test("only account history accepts the legacy digest UUID cursor and binds it to the authenticated principal", async () => {
  const tenantId = randomUUID();
  const cursor = "abcdaaaa-aaaa-0000-0000-aaaaaaaaaaaa";
  assert.throws(
    () => listCursor(cursor),
    (error) => error.getStatus() === 400,
  );
  const request = { principal: { tenantId, userId } };
  const controller = new OwnAccountController(
    {},
    {},
    {
      page: (...args) => args,
    },
  );
  assert.deepEqual(await controller.signInHistory(request, cursor, "1"), [
    tenantId,
    userId,
    cursor,
    1,
  ]);
  for (const bad of ["", "invalid", [cursor], cursor + "x"])
    await assert.rejects(
      controller.signInHistory(request, bad, "1"),
      (error) => error.getStatus() === 400,
    );
});
