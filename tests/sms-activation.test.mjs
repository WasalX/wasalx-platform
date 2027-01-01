import assert from "node:assert/strict";
import test from "node:test";
import { RequestMethod } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { SmsActivationController } from "../services/control-api/dist/sms-activation.controller.js";
import { smsFixture } from "./messaging-provisioning-sms-fixture.mjs";

const tenantId = "00000000-0000-4000-8000-000000000001";
const request = {
  id: "sms-test",
  query: {},
  principal: {
    tenantId,
    userId: "00000000-0000-4000-8000-000000000002",
    role: "tenant_owner",
  },
};
const status = (code) => (error) =>
  error.getStatus?.() === code &&
  !/synthetic|secret:|1202555/u.test(JSON.stringify(error));

function fixture(provider = "vonage-sms") {
  const f = smsFixture(tenantId, {
    connectionId: "00000000-0000-4000-8000-000000000003",
    version: 1,
    provider,
  });
  const opened = [];
  const db = {
    async withTenant(id) {
      opened.push(id);
      throw new Error("synthetic-secret");
    },
  };
  const controller = new SmsActivationController(
    db,
    f.writer,
    f.secrets,
    f.runtime,
  );
  return { ...f, opened, controller };
}

test("native SMS activation requires tenant writer permission and a private POST", () => {
  const handler = SmsActivationController.prototype.activate;
  assert.equal(
    Reflect.getMetadata("path", SmsActivationController),
    "v1/messaging/connections/sms",
  );
  assert.equal(Reflect.getMetadata("path", handler), "activate");
  assert.equal(Reflect.getMetadata("method", handler), RequestMethod.POST);
  assert.equal(
    Reflect.getMetadata("wasalx:permission", handler),
    "connection:write",
  );
  assert.equal(Reflect.getMetadata("wasalx:public", handler), undefined);
  assert.deepEqual(Reflect.getMetadata("__headers__", handler), [
    { name: "Cache-Control", value: "no-store" },
  ]);
});

test("no reservation while the runtime, adopted callback or verifier is missing", async () => {
  await assert.rejects(
    new SmsActivationController().activate(request, {}),
    status(503),
  );
  for (const provider of ["twilio-sms", "vonage-sms", "unifonic-sms"]) {
    for (const patch of [
      { ready: async () => false },
      { bindCallback: undefined },
      { smsSenderVerifier: () => ({ verifySender: assert.fail }) },
    ]) {
      const f = fixture(provider);
      Object.assign(f.runtime, patch);
      await assert.rejects(f.controller.activate(request, f.body), status(503));
      assert.deepEqual(
        [f.opened, f.writes, f.reads, f.callbacks],
        [[], [], [], []],
      );
    }
  }
});

test("never accept client identity, paths, routes, proof or revision overrides", async () => {
  const f = fixture();
  for (const key of [
    "tenantId",
    "actorId",
    "stageId",
    "revisionId",
    "routeTokenHash",
    "verified",
    "secretReference",
  ]) {
    await assert.rejects(
      f.controller.activate(request, { ...f.body, [key]: "synthetic-secret" }),
      status(400),
    );
  }
  await assert.rejects(
    f.controller.activate(
      { ...request, query: { token: "synthetic-secret" } },
      f.body,
    ),
    status(400),
  );
  await assert.rejects(
    f.controller.activate(request, {
      ...f.body,
      credentials: { ...f.body.credentials, routeToken: "r".repeat(43) },
    }),
    status(400),
  );
  assert.deepEqual(f.opened, []);
});

test("reservation failures are redacted and stop before provider verification", async () => {
  const f = fixture();
  await assert.rejects(f.controller.activate(request, f.body), status(503));
  assert.deepEqual(f.opened, [tenantId]);
  assert.deepEqual([f.writes, f.reads, f.callbacks], [[], [], []]);
});

test("rejects a reservation without tenant write access before any credential read", async () => {
  const f = fixture();
  await assert.rejects(
    f.controller.activate(
      { ...request, principal: { ...request.principal, role: "agent" } },
      f.body,
    ),
    status(403),
  );
  assert.deepEqual(
    [f.opened, f.writes, f.reads, f.callbacks],
    [[], [], [], []],
  );
});
