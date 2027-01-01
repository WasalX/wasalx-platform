import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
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
