import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { accountIdentity } from "./messaging-account-fixture.mjs";
import {
  reserveMessagingProviderIdentity as reserve,
  confirmMessagingProviderIdentity as confirm,
} from "../services/control-api/dist/messaging-provider-identity.js";

const binding = {
  tenantId: randomUUID(),
  connectionId: randomUUID(),
  connectionVersion: "2",
  revisionId: null,
};
const bot = { provider: "telegram", botId: "890142627159" };
const slack = { provider: "slack", appId: "ASYNTH7", teamId: "TSYNTH8" };
const bind = { action: "BIND" };
const conflict = (e) => e.getStatus?.() === 409 && !e.cause;

test("only provider identities determine the digest and raw IDs never reach SQL", async () => {
  async function key(scope, verified) {
    let digest;
    const client = {
      async query(sql, args) {
        const statement = JSON.stringify([sql, args]);
        for (const raw of [
          bot.botId,
          slack.appId,
          slack.teamId,
          "injected",
          "USYNTH72",
        ])
          assert.equal(statement.includes(raw), false);
        digest = args[5];
        return { rows: [{ claimId: randomUUID(), status: "STARTED" }] };
      },
    };
    await reserve(client, scope, verified, bind);
    assert.match(digest, /^[a-f0-9]{64}$/u);
    return digest;
  }
  const other = {
    ...binding,
    tenantId: randomUUID(),
    connectionId: randomUUID(),
  };
  assert.equal(
    await key(binding, bot),
    await key(other, { ...bot, digest: "injected" }),
  );
  assert.equal(
    await key(binding, slack),
    await key(other, { ...slack, botUserId: "USYNTH72" }),
  );
  assert.notEqual(
    await key(binding, bot),
    await key(binding, { ...bot, botId: "890142627158" }),
  );
  assert.notEqual(
    await key(binding, slack),
    await key(binding, { ...slack, teamId: "TSYNTH9" }),
  );
  assert.notEqual(
    await key(binding, slack),
    await key(binding, { ...slack, appId: "ASYNTH9" }),
  );
});

test("malformed evidence, scopes and confirmation IDs fail before SQL", async () => {
  const client = { query: () => assert.fail("no DB call expected") };
  for (const identity of [
    { provider: "custom_http" },
    { ...bot, botId: 42 },
    { ...bot, botId: "01" },
    { ...bot, botId: "9007199254740992" },
    { ...slack, appId: "a123" },
    { ...slack, teamId: "T1 " },
    { ...slack, teamId: undefined },
  ])
    await assert.rejects(reserve(client, binding, identity, bind), conflict);
  for (const change of [
    { tenantId: "" },
    { connectionVersion: 2 },
    { revisionId: undefined },
    { connectionVersion: "02" },
  ])
    await assert.rejects(
      reserve(client, { ...binding, ...change }, bot, bind),
      conflict,
    );
  await assert.rejects(
    reserve(client, binding, bot, { action: "UNBIND" }),
    conflict,
  );
  await assert.rejects(confirm(client, binding, bot, bind, null), conflict);
});

test("contention does not reveal owner data", async () => {
  for (const code of ["40001", "40P01", "55P03"]) {
    const client = {
      async query() {
        throw Object.assign(new Error("owner"), { code });
      },
    };
    await assert.rejects(reserve(client, binding, bot, bind), conflict);
  }
});

test("verified account keys use stable X IDs and app-scoped TikTok open IDs only", async () => {
  for (const [provider, id, appId, tuple] of [
    ["x", "9876543210987654321", null, ["x", "9876543210987654321"]],
    [
      "tiktok",
      "Biz_A-1",
      "791234567890",
      ["tiktok", "791234567890", "Biz_A-1"],
    ],
  ]) {
    const digest = createHash("sha256")
      .update(JSON.stringify(tuple))
      .digest("hex");
    const client = {
      async query(sql, args) {
        assert.deepEqual(args, [
          binding.tenantId,
          binding.connectionId,
          "2",
          null,
          provider,
          digest,
          "BIND",
          null,
          null,
        ]);
        assert.equal(sql.includes(id), false);
        return { rows: [{ status: "STARTED", claimId: randomUUID() }] };
      },
    };
    const identity = accountIdentity(binding, provider, id, appId);
    await reserve(
      client,
      binding,
      { ...identity, appId: "injected", digest: "injected" },
      bind,
    );
    await reserve(
      client,
      binding,
      accountIdentity(binding, provider, id, appId),
      bind,
    );
  }
});

test("account evidence must be fresh, server-bound and independently rechecked on confirmation", async (t) => {
  const now = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ["Date"], now });
  const reject = {
    query: () => assert.fail("unverified identity reached SQL"),
  };
  for (const provider of ["x", "tiktok"]) {
    const id = provider === "x" ? "1234" : "Biz_A-1";
    const identity = accountIdentity(binding, provider, id, "123456789");
    const { apps, registration } = identity;
    for (const change of [
      { apps: undefined },
      { registration: undefined },
      { accountId: "01234", businessId: "biz_a-1" },
      { accountId: 1234, businessId: null },
      { accountId: "4567", businessId: "secret://not-an-id" },
      ...[
        { provider: provider === "x" ? "tiktok" : "x" },
        { tenantId: randomUUID() },
        { connectionId: randomUUID() },
        { revisionId: "d".repeat(64) },
        { version: 3 },
      ].map((change) => ({ registration: { ...registration, ...change } })),
    ])
      await assert.rejects(
        reserve(reject, binding, { ...identity, ...change }, bind),
        conflict,
      );
    if (provider === "tiktok") {
      for (const change of [
        { revisionId: "b".repeat(64) },
        { appId: null },
        { provider: "x" },
      ]) {
        const mismatch = {
          ...apps,
          attemptRegistration: () => ({
            ...apps.attemptRegistration(),
            ...change,
          }),
        };
        await assert.rejects(
          reserve(reject, binding, { ...identity, apps: mismatch }, bind),
          conflict,
        );
      }
    }
    const proof = apps.accountProof(registration, id);
    const claimId = randomUUID();
    const client = {
      query: async () => ({ rows: [{ status: "STARTED", claimId }] }),
    };
    const active = {
      ...binding,
      revisionId: randomUUID(),
      connectionVersion: "3",
    };
    await assert.rejects(
      reserve(reject, { ...active, connectionVersion: "2" }, identity, bind),
      conflict,
    );
    assert.equal(
      (await reserve(client, active, identity, bind)).status,
      "STARTED",
    );
    proof.expiresAtMs = now;
    await assert.rejects(
      confirm(reject, active, identity, bind, claimId),
      conflict,
    );
    await assert.rejects(
      reserve(reject, active, identity, { action: "UNBIND", claimId }),
      conflict,
    );
  }
});

test("a blocked transition cannot return a receipt after account withdrawal", async () => {
  for (const provider of ["x", "tiktok"]) {
    const identity = accountIdentity(binding, provider, "1234", "9876");
    let calls = 0;
    const client = {
      async query() {
        calls++;
        identity.apps.accountProof = () => {
          throw new Error("private registration details");
        };
        return { rows: [{ status: "STARTED", claimId: randomUUID() }] };
      },
    };
    await assert.rejects(reserve(client, binding, identity, bind), conflict);
    assert.equal(calls, 1);
  }
});
