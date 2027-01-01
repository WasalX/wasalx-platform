import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect } from "node:net";
import { ConflictException, Controller, Get, Module, RequestMethod, ValidationPipe } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { NestFactory } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";
import { TenantDrainService } from "../services/control-api/dist/tenant-drain.service.js";
import { RoutingConnectorsConfig } from "../services/control-api/dist/routing-connectors.config.js";
import { SecretProvisioningService } from "../services/control-api/dist/secret-provisioning.service.js";
import { META_WEBHOOK_MAX_BYTES } from "../services/control-api/dist/webhook-security.js";
import { metaDirectIdentityChangeEvidence, metaDirectTransitionEvidence } from "../packages/core/dist/meta-direct-identity.js";

async function metaAppRegistry(t) {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00Z") });
  const folder = await mkdtemp(join(tmpdir(), "wasalx-meta-apps-"));
  const path = join(folder, "apps.json");
  const apps = ["10001", "10002"].map(appId => ({
    appId, secretReference: `secret://synthetic/${appId}/hmac`, verifyTokenReference: `secret://synthetic/${appId}/verify`,
  }));
  const secretValue = reference => `synthetic-value:${reference}`;
  const defaults = {
    META_WEBHOOK_APPS_FILE: path, META_APP_ID: apps[0].appId,
    META_APP_SECRET_REFERENCE: apps[0].secretReference, META_VERIFY_TOKEN: secretValue(apps[0].verifyTokenReference),
    WASALX_TEST_RECIPIENT_ALLOWLIST: "*",
  };
  const previous = Object.fromEntries(Object.keys(defaults).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(defaults)) process.env[key] = value;
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(folder, { recursive: true });
  });
  const writeRows = rows => writeFile(path, JSON.stringify({ schemaVersion: 1, apps: rows }));
  await writeRows(apps);
  return { apps, writeRows, secretValue };
}

test("Meta registry without a row for META_APP_ID prevents startup", async t => {
  const { apps, writeRows } = await metaAppRegistry(t);
  await writeRows([apps[1]]);
  assert.throws(() => new WebhookIngressController({}, {}, {}), /META_APP_ID must identify an app/u);
});

test("Meta registry with a different default secret reference prevents startup", async t => {
  const { apps, writeRows } = await metaAppRegistry(t);
  await writeRows([{ ...apps[0], secretReference: "secret://synthetic/replacement" }, apps[1]]);
  assert.throws(() => new WebhookIngressController({}, {}, {}), /META_APP_SECRET_REFERENCE must match/u);
});

test("Meta registry with a different default verification token prevents startup without exposing either value", async t => {
  const { apps: [defaultApp, secondApp], secretValue } = await metaAppRegistry(t);
  const sidecar = { resolveHmac: async reference => secretValue(reference) };
  process.env.META_VERIFY_TOKEN = secretValue(secondApp.verifyTokenReference);
  class TestModule {}
  Module({ controllers: [WebhookIngressController], providers: [
    { provide: WebhookSecretService, useValue: sidecar },
    ...[DatabaseService, TenantDrainService, RoutingConnectorsConfig, SecretProvisioningService]
      .map(provide => ({ provide, useValue: {} })),
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), { logger: false });
  t.after(() => app.getHttpAdapter().close());
  await assert.rejects(app.init(), {
    message: `META_WEBHOOK_APPS_FILE app ${defaultApp.appId} verification token must match META_VERIFY_TOKEN`,
  });
});

test("Meta app callbacks isolate signatures, verification tokens and tenant routes", async t => {
  const { apps, writeRows, secretValue } = await metaAppRegistry(t);
  const lookups = [], secrets = [], admitted = [], wakes = [];
  const routes = new Map(apps.map((app, index) => [`2000${index + 1}`, {
    tenant_id: `fixture-tenant-${index}`, connection_id: `fixture-connection-${index}`,
    provider: "META", hmac_secret_reference: app.secretReference,
  }]));
  const stored = new Map();
  const database = {
    resolveMetaWebhookApp: async appId => stored.get(appId) ?? null,
    resolveMetaWebhookRoute: async phone => { lookups.push(phone); return routes.get(phone) ?? null; },
    acceptWebhookEvent: async (route, input, appId) => {
      admitted.push([route.tenant_id, appId, input.metaRoutingEvidence.accountId]);
      return { id: "synthetic", duplicate: false };
    },
  };
  const secretSidecar = { resolveHmac: async (reference, owner) => {
    assert.deepEqual(owner, { kind: "exact", expectedReference: reference });
    secrets.push(reference);
    return secretValue(reference);
  } };
  class TestModule {}
  Module({ controllers: [WebhookIngressController], providers: [
    { provide: DatabaseService, useValue: database },
    { provide: WebhookSecretService, useValue: secretSidecar },
    { provide: TenantDrainService, useValue: { wakeInbound: async tenant => wakes.push(tenant) } },
    { provide: RoutingConnectorsConfig, useValue: {} },
    { provide: SecretProvisioningService, useValue: {} },
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), { logger: false, rawBody: true });
  t.after(() => app.close());
  await app.init();
  assert.deepEqual(secrets, [apps[0].verifyTokenReference]);
  const send = (path, signer, phone) => {
    const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "30001", changes: [{
      field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: phone },
        statuses: [{ id: "wamid.synthetic", status: "delivered", timestamp: String(Date.now() / 1000) }] },
    }] }] });
    const digest = createHmac("sha256", secretValue(signer.secretReference)).update(payload).digest("hex");
    return app.inject({ method: "POST", url: path, payload, headers: {
      "content-type": "application/json", "x-hub-signature-256": `sha256=${digest}`,
    } });
  };
  const verify = (appId, signer) => app.inject({ method: "GET", url: `/webhooks/meta/apps/${appId}?` + new URLSearchParams({
    "hub.mode": "subscribe", "hub.challenge": "123", "hub.verify_token": secretValue(signer.verifyTokenReference),
  }) });
  for (const [index, registered] of apps.entries()) {
    const other = apps[1 - index], phone = `2000${index + 1}`, url = `/webhooks/meta/apps/${registered.appId}`;
    assert.equal((await verify(registered.appId, registered)).body, "123");
    assert.equal((await verify(registered.appId, other)).statusCode, 401);
    const previousLookups = lookups.length;
    assert.equal((await send(url, other, phone)).statusCode, 401);
    assert.equal(lookups.length, previousLookups);
    assert.deepEqual((await send(url, registered, `2000${2 - index}`)).json(), {
      accepted: true, count: 0, duplicates: 0, unrouted: 1,
    });
    assert.equal((await send(url, registered, phone)).json().count, 1);
  }
  assert.equal((await send("/webhooks/meta", apps[1], "20002")).statusCode, 401);
  const before = [secrets.length, lookups.length];
  assert.equal((await send("/webhooks/meta/apps/99999", apps[0], "20001")).statusCode, 404);
  assert.equal((await verify("99999", apps[0])).statusCode, 404);
  assert.deepEqual([secrets.length, lookups.length], before);
  assert.deepEqual(admitted, [["fixture-tenant-0", "10001", "30001"], ["fixture-tenant-1", "10002", "30001"]]);
  assert.deepEqual(wakes, ["fixture-tenant-0", "fixture-tenant-1"]);

  // An app saved in the operator console replaces its file entry without a restart.
  stored.set("10002", { ...apps[1], enabled: false });
  assert.equal((await verify("10002", apps[1])).statusCode, 404);
  assert.equal((await send("/webhooks/meta/apps/10002", apps[1], "20002")).statusCode, 404);
  const replacement = { appId: "10002", secretReference: "secret://synthetic/replaced/hmac", verifyTokenReference: "secret://synthetic/replaced/verify" };
  stored.set("10002", { ...replacement, enabled: true });
  assert.equal((await verify("10002", replacement)).body, "123");
  assert.equal((await verify("10002", apps[1])).statusCode, 401);
  assert.equal((await send("/webhooks/meta/apps/10002", apps[1], "20002")).statusCode, 401);
  // A stored row never replaces the main app, which the server configuration owns.
  stored.set("10001", { ...replacement, appId: "10001", enabled: true });
  assert.equal((await verify("10001", apps[0])).body, "123");

  for (const row of [{ ...apps[1], appId: apps[0].appId }, { ...apps[1], secretReference: apps[0].secretReference },
    { ...apps[1], verifyTokenReference: "plaintext-is-not-a-reference" }]) {
    await writeRows([apps[0], row]);
    assert.throws(() => new WebhookIngressController(database, secretSidecar, {}), /invalid or duplicate app row at index 1/u);
  }
});

test("neutral Meta ingress validates shapes and rejects cross-tenant phone variants before admission", async t => {
  const previous = Object.fromEntries(["META_APP_ID", "META_APP_SECRET_REFERENCE", "WASALX_TEST_RECIPIENT_ALLOWLIST"].map(key => [key, process.env[key]]));
  process.env.META_APP_ID = "10001";
  process.env.META_APP_SECRET_REFERENCE = "secret://synthetic/meta-neutral";
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const secret = "synthetic-neutral-secret";
  const admitted = [];
  let neutralSecretReference = process.env.META_APP_SECRET_REFERENCE;
  const database = {
    resolveMessagingWebhookRoute: async () => ({ tenant_id: "tenant-a", connection_id: "neutral-a", legacy_connection_id: "legacy-a", provider: "META", provider_path: "meta", hmac_secret_reference: neutralSecretReference, legacy_route_key: "55500000001" }),
    resolveMetaWebhookRoute: async phone => phone === "55500000001"
      ? { tenant_id: "tenant-a", connection_id: "legacy-a", provider: "META", hmac_secret_reference: process.env.META_APP_SECRET_REFERENCE }
      : { tenant_id: "tenant-b", connection_id: "legacy-b", provider: "META", hmac_secret_reference: process.env.META_APP_SECRET_REFERENCE },
    acceptWebhookEvent: async (_route, input) => { admitted.push(input); return { id: "event", duplicate: false }; },
  };
  class TestModule {}
  Module({ controllers: [WebhookIngressController], providers: [
    { provide: DatabaseService, useValue: database },
    { provide: WebhookSecretService, useValue: { resolveHmac: async () => secret } },
    { provide: TenantDrainService, useValue: { wakeInbound: async () => {} } },
    { provide: RoutingConnectorsConfig, useValue: {} }, { provide: SecretProvisioningService, useValue: {} },
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), { logger: false, rawBody: true });
  t.after(() => app.close()); await app.init();
  const send = async payload => { const body = JSON.stringify(payload); return app.inject({ method: "POST", url: "/webhooks/channels/meta/abcdefghijklmnopqrstuvwxyz0123456789", payload: body, headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}` } }); };
  const message = { id: "wamid.neutral", from: "15550000001", timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "hello" } };
  const valid = { object: "whatsapp_business_account", entry: [{ id: "30001", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "55500000001" }, messages: [message] } }] }] };
  assert.equal((await send(valid)).statusCode, 202);
  assert.equal(admitted.length, 1);
  neutralSecretReference = "secret://synthetic/unknown-meta-app";
  assert.equal((await send(valid)).statusCode, 404);
  neutralSecretReference = process.env.META_APP_SECRET_REFERENCE;
  assert.equal((await send({ ...valid, entry: [{ ...valid.entry[0], changes: [{ field: "messages", value: null }] }] })).statusCode, 400);
  assert.equal((await send({ ...valid, entry: [{ ...valid.entry[0], id: "not-numeric" }] })).statusCode, 400);
  assert.equal((await send({ ...valid, entry: [{ id: "30001", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phone_number_id: "bad-phone" }, messages: [message] } }] }] })).statusCode, 400);
  const mixedHandover = { ...valid, entry: [...valid.entry, { id: "30002", changes: [{ field: "messaging_handovers", value: { recipient: { phone_number_id: "55500000002" }, type: "control_taken", timestamp: String(Math.floor(Date.now() / 1000)) } }] }] };
  assert.equal((await send(mixedHandover)).statusCode, 404);
  const mixedCamelPhone = { ...valid, entry: [...valid.entry, { id: "30002", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { phoneNumberId: "55500000002" }, messages: [message] } }] }] };
  assert.equal((await send(mixedCamelPhone)).statusCode, 404);
  const mixedWabaAccountUpdate = { ...valid, entry: [...valid.entry, { id: "30002", changes: [{ field: "account_update", value: { event: "ACCOUNT_VIOLATION" } }] }] };
  assert.equal((await send(mixedWabaAccountUpdate)).statusCode, 404);
  const mixedWabaTemplate = { ...valid, entry: [...valid.entry, { id: "30002", changes: [{ field: "message_template_status_update", value: { event: "PAUSED", message_template_id: 1, metadata: { phone_number_id: "55500000001" } } }] }] };
  assert.equal((await send(mixedWabaTemplate)).statusCode, 404);
  const mixedMissingPhone = { ...valid, entry: [...valid.entry, { id: "30002", changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: {}, messages: [message] } }] }] };
  assert.equal((await send(mixedMissingPhone)).statusCode, 404);
  const spoofedHandoverMetadata = { object: "whatsapp_business_account", entry: [{ id: "30002", changes: [{ field: "messaging_handovers", value: { metadata: { phone_number_id: "55500000001" }, type: "control_taken", timestamp: String(Math.floor(Date.now() / 1000)) } }] }] };
  assert.equal((await send(spoofedHandoverMetadata)).statusCode, 404);
  assert.equal(admitted.length, 1);
});

test("Meta app binding covers each webhook admission path", async t => {
  const { apps: [app, foreignApp] } = await metaAppRegistry(t);
  const account = "30001", phone = "20001", peer = "15550009999";
  const time = Date.now() / 1000;
  const metadata = { phone_number_id: phone };
  const text = { id: "wamid.synthetic", from: peer, timestamp: String(time), type: "text", text: { body: "Fixture" } };
  const identity = { field: "messages", value: { metadata, messages: [{
    id: "wamid.identity", from: peer, timestamp: String(time), type: "system",
    system: { type: "user_changed_number", wa_id: "15550009998" },
  }] } };
  const passive = { field: "standby", value: { messaging_product: "whatsapp", metadata, standby: { messages: [text] } } };
  const malformed = { ...passive, value: { ...passive.value, standby: null } };
  const coexistence = { field: "history", value: { messaging_product: "whatsapp",
    metadata: { ...metadata, display_phone_number: "15550009997" },
    history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [{ id: peer, messages: [text] }] }],
  } };
  const lifecycle = { field: "account_update", value: { event: "ACCOUNT_OFFBOARDED" } };
  const template = { field: "message_template_status_update", value: { event: "PAUSED", message_template_id: 60001 } };
  const cases = [
    { name: "guarded identity hold", change: identity, kind: "messages", guarded: true, paused: true },
    { name: "unresolved routing hold", change: malformed, kind: "meta.routing.unresolved" },
    { name: "passive routing unit", change: passive, kind: "meta.routing.passive" },
    { name: "coexistence history", change: coexistence, kind: "coexistence" },
    { name: "paused identity fallback", change: identity, kind: "messages", paused: true },
    { name: "account lifecycle hold", change: lifecycle, kind: "meta.account.lifecycle.block" },
    { name: "template safety marker", change: template, kind: "template" },
  ];
  for (const { name, change, kind, guarded, paused } of cases) await t.test(name, async () => {
    process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = guarded ? JSON.stringify([peer]) : "*";
    const route = { tenant_id: "tenant-a", connection_id: "connection-a", provider: "META",
      provider_session_id: "session-a", phone_number_id: phone, waba_id: account, app_id: app.appId,
      route_state: paused ? "PAUSED" : "ACTIVE", hmac_secret_reference: app.secretReference };
    const accepted = [], wakes = [];
    let templateTransactions = 0;
    let active = true;
    let lockedReference = app.secretReference;
    const accept = async (selected, event, verifiedAppId) => {
      assert.equal(selected, route);
      assert.equal(verifiedAppId, app.appId);
      accepted.push(event.eventType ?? "coexistence");
      return { id: "synthetic", duplicate: false };
    };
    const database = {
      resolveMetaWebhookRoute: async () => paused ? null : route,
      resolveMetaIdentityWebhookRoute: async () => route,
      resolveMetaRoutingRoutes: async (_account, _phone, appId, reference) => {
        assert.deepEqual([appId, reference], [app.appId, app.secretReference]);
        return [route];
      },
      resolveMetaLifecycleRoutes: async () => [route],
      acceptWebhookEvent: accept, acceptMetaRoutingEvent: accept,
      acceptMetaCoexistenceEvent: accept, acceptMetaLifecycleEvent: accept,
      withTenant: async (_tenant, work) => {
        templateTransactions++;
        return work({ query: async (sql, params) => {
          if (sql.includes("lock_current_active_tenant")) return { rows: [{ active }] };
          if (sql.includes("FROM webhook_routes")) {
            assert.match(sql, /hmac_secret_reference=\$3[\s\S]+FOR SHARE/u);
            assert.equal(params[2], app.secretReference);
            return { rowCount: Number(lockedReference === params[2]) };
          }
          assert.match(sql, /invalidate_meta_template_account/u);
          accepted.push("template");
          return { rows: [{ value: { accepted: true, duplicate: false } }] };
        } });
      },
    };
    const body = { object: "whatsapp_business_account", entry: [{ id: account, time, changes: [change] }] };
    const rawBody = Buffer.from(JSON.stringify(body));
    const secret = "synthetic-webhook-app-a";
    const request = { rawBody, headers: { "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}` } };
    const controller = new WebhookIngressController(database, { resolveHmac: async () => secret }, {
      wakeInbound: async tenant => wakes.push(tenant),
    });
    const receive = () => controller.meta(request, body, app.appId);
    assert.equal((await receive()).count, 1);
    assert.deepEqual(accepted.splice(0), [kind]);
    assert.deepEqual(wakes.splice(0), kind === "template" ? [] : [route.tenant_id]);
    const before = templateTransactions;
    route.hmac_secret_reference = foreignApp.secretReference;
    assert.equal((await receive()).count, 0);
    assert.deepEqual(accepted, []);
    assert.deepEqual(wakes, []);
    assert.equal(templateTransactions, before);

    if (kind === "template") {
      route.hmac_secret_reference = app.secretReference;
      lockedReference = foreignApp.secretReference;
      assert.equal((await receive()).count, 0, "A route rebound after lookup cannot invalidate templates");
      assert.equal(templateTransactions, before + 1);
      lockedReference = app.secretReference;
      active = false;
      assert.equal((await receive()).count, 0, "An inactive tenant cannot admit a template marker");
      assert.deepEqual(accepted, []);
    }
  });
});

test("lifecycle transaction rejects a newly resolved route with a different secret reference", async () => {
  const route = { tenant_id: "tenant-a", connection_id: "connection-a", waba_id: "30001",
    app_id: "10001", provider_session_id: "session-a", session_ownership_state: "ACTIVE",
    phone_number_id: "20001", route_state: "ACTIVE", hmac_secret_reference: "secret://synthetic/10001/hmac" };
  const rebound = { ...route, hmac_secret_reference: "secret://synthetic/10002/hmac" };
  const database = Object.create(DatabaseService.prototype);
  let inserts = 0;
  database.withTenant = async (_tenant, work) => work({ query: async (sql, params) => {
    if (sql.includes("lock_current_active_tenant")) return { rows: [{ active: true }] };
    if (sql.includes("FROM event_inbox")) return { rows: [] };
    if (sql.includes("app.resolve_meta_lifecycle_routes")) {
      const rows = sql.includes("hmac_secret_reference=$5") && params[4] !== rebound.hmac_secret_reference ? [] : [rebound];
      return { rows };
    }
    if (sql.startsWith("INSERT INTO event_inbox")) { inserts++; return { rows: [{ id: "synthetic" }] }; }
    return { rowCount: 1 };
  } });
  await assert.rejects(() => database.acceptMetaLifecycleEvent(route, {
    providerEventId: "synthetic", eventType: "meta.account.lifecycle.block", payload: {}, payloadSha256: "a".repeat(64),
  }, route.app_id), { status: 404 });
  assert.equal(inserts, 0);
});

test("Meta verification rejects repeated query values and only echoes a decimal challenge as plain text", async (t) => {
  const previous = process.env.META_VERIFY_TOKEN;
  const token = "synthetic,verification-token";
  process.env.META_VERIFY_TOKEN = token;
  t.after(() => {
    if (previous === undefined) delete process.env.META_VERIFY_TOKEN;
    else process.env.META_VERIFY_TOKEN = previous;
  });
  class TestModule {}
  Module({
    controllers: [WebhookIngressController],
    providers: [DatabaseService, WebhookSecretService, TenantDrainService, RoutingConnectorsConfig, SecretProvisioningService]
      .map(provide => ({ provide, useValue: {} })),
  })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter(), { logger: false });
  t.after(() => app.close());
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  await app.init();
  await app.getHttpAdapter().getInstance().ready();

  const fields = { "hub.mode": "subscribe", "hub.verify_token": token, "hub.challenge": "00123" };
  const verify = query => app.inject({ method: "GET", url: "/webhooks/meta?" + query });
  const response = await verify(new URLSearchParams(fields));
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, fields["hub.challenge"]);
  assert.equal(response.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(response.headers["x-content-type-options"], "nosniff");
  for (const [key, value] of Object.entries(fields)) {
    const query = new URLSearchParams(fields);
    query.append(key, value);
    assert.equal((await verify(query)).statusCode, 400, key);
  }
  // String coercion would turn the two query values into the configured token.
  const splitToken = new URLSearchParams(fields);
  splitToken.delete("hub.verify_token");
  for (const part of token.split(",")) splitToken.append("hub.verify_token", part);
  const rejected = await verify(splitToken);
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().message, "Meta verification parameters are invalid");

  const missingToken = new URLSearchParams(fields);
  missingToken.delete("hub.verify_token");
  assert.equal((await verify(missingToken)).statusCode, 401);
  assert.equal((await verify(new URLSearchParams({ ...fields, "hub.verify_token": "wrong-token" }))).statusCode, 401);
  assert.equal((await verify(new URLSearchParams({ ...fields, "hub.challenge": "<b>verification</b>" }))).statusCode, 400);
});

test("signed Meta status corrections use canonical isolated payloads without changing routing or conflict fences",async(t)=>{
  const previous={secret:process.env.META_APP_SECRET_REFERENCE,app:process.env.META_APP_ID};
  process.env.META_APP_SECRET_REFERENCE="secret://test/meta/app";process.env.META_APP_ID="123456789";
  t.after(()=>{for(const [key,value] of [["META_APP_SECRET_REFERENCE",previous.secret],["META_APP_ID",previous.app]]){if(value===undefined)delete process.env[key];else process.env[key]=value}});
  const secret="synthetic-price-secret",durable=new Map(),lookups=[],events=[];
  const route={tenant_id:"tenant-a",connection_id:"connection-a",provider:"META"};
  class TestModule{}
  Module({controllers:[WebhookIngressController],providers:[
    {provide:DatabaseService,useValue:{resolveMetaWebhookRoute:async phone=>{lookups.push(phone);return phone==="12345"?route:null},acceptWebhookEvent:async(actual,input)=>{
      assert.equal(actual,route);const old=durable.get(input.providerEventId);
      if(old&&input.payloadSha256!==old.payloadSha256)throw new ConflictException("Webhook event ID conflicts with an earlier payload");
      if(!old)durable.set(input.providerEventId,input);events.push(input);return{id:"synthetic",duplicate:Boolean(old)};
    }}},
    {provide:WebhookSecretService,useValue:{resolveHmac:async()=>secret}},
    {provide:TenantDrainService,useValue:{wakeInbound:async()=>{}}},
    {provide:RoutingConnectorsConfig,useValue:{}},{provide:SecretProvisioningService,useValue:{}},
  ]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter({bodyLimit:META_WEBHOOK_MAX_BYTES}),{logger:false,rawBody:true});
  t.after(()=>app.close());await app.init();await app.getHttpAdapter().getInstance().ready();
  const timestamp=String(Math.floor(Date.now()/1000));
  const status={id:"wamid.pricing",status:"delivered",timestamp,recipient_user_id:"SA.synthetic",pricing:{billable:false,pricing_model:"PMP",category:"service",type:"free_customer_service"}};
  const body=item=>({object:"whatsapp_business_account",entry:[{id:"987654",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:"12345"},statuses:[item]}}]}]});
  const inject=async(value,bad=false)=>{const payload=JSON.stringify(value);return app.inject({method:"POST",url:"/webhooks/meta",headers:{"content-type":"application/json","x-hub-signature-256":"sha256="+(bad?"0".repeat(64):createHmac("sha256",secret).update(payload).digest("hex"))},payload})};
  assert.equal((await inject(body(status))).json().count,1);
  assert.equal((await inject(body(status))).json().duplicates,1);
  const reordered=Object.fromEntries(Object.entries(status).reverse());reordered.pricing=Object.fromEntries(Object.entries(status.pricing).reverse());
  assert.equal((await inject(body(reordered))).json().duplicates,1);
  const correction={...status,pricing:{...status.pricing,billable:true,type:"regular"}};
  assert.equal((await inject(body(correction))).json().count,1);assert.equal(durable.size,2);
  for(const changed of [{recipient_user_id:"SA.other"},{errors:[{code:131000}]}])assert.equal((await inject(body({...correction,...changed}))).statusCode,409,'Nonpricing changes retain the existing payload-conflict fence');
  assert.equal(durable.size,2);
  const foreignEnvelope=body(correction);foreignEnvelope.entry[0].id="999999";
  assert.equal((await inject(foreignEnvelope)).json().count,1,"Envelope account is an observation, not a route or payer assertion");
  assert.equal(events.at(-1).payload.entry[0].id,"999999");assert(lookups.every(phone=>phone==="12345"));
  const foreignPhone=body(correction);foreignPhone.entry[0].changes[0].value.metadata.phone_number_id="77777";
  const foreignResponse=(await inject(foreignPhone)).json();assert.equal(foreignResponse.count,0);assert.equal(foreignResponse.unrouted,1);
  for(const pricing of [null,[],{...status.pricing,billable:"true"},{...status.pricing,category:"unknown"}])assert.equal((await inject(body({...status,pricing}))).json().count,1);
  const absent={...status};delete absent.pricing;assert.equal((await inject(body(absent))).json().count,1);
  const count=durable.size;assert.equal((await inject(body(correction),true)).statusCode,401);
  assert.equal((await inject(body({...status,timestamp:String(Number(timestamp)-8*86400)}))).statusCode,401);assert.equal(durable.size,count);
});

test("path-scoped Nest middleware protects origin and absolute-form HTTP targets",async(t)=>{
  class PrivateController { get(){return "middleware bypassed"} }
  Controller("private")(PrivateController);
  Get()(PrivateController.prototype,"get",Object.getOwnPropertyDescriptor(PrivateController.prototype,"get"));
  class TestModule { configure(consumer){consumer.apply((_req,res)=>{res.statusCode=403;res.end("blocked")}).forRoutes({path:"private",method:RequestMethod.GET})} }
  Module({controllers:[PrivateController]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter(),{logger:false});
  t.after(()=>app.close());await app.listen(0,"127.0.0.1");
  const port=app.getHttpServer().address().port;
  for(const target of ["/private",`http://127.0.0.1:${port}/private`]){
    const response=await new Promise((resolve,reject)=>{
      const socket=connect(port,"127.0.0.1",()=>socket.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      let bytes="";socket.setEncoding("utf8");socket.setTimeout(5000,()=>socket.destroy(new Error("HTTP regression timed out")));
      socket.on("data",chunk=>{bytes+=chunk});socket.on("error",reject);socket.on("end",()=>resolve(bytes));
    });
    assert.match(response,/^HTTP\/1\.1 403 /u);assert.match(response,/blocked$/u);assert.doesNotMatch(response,/middleware bypassed/u);
  }
});

test("signed Business app chunks use only inert admission; malformed mixed envelopes are atomic", async t => {
  const before = { secret: process.env.META_APP_SECRET_REFERENCE, app: process.env.META_APP_ID };
  Object.assign(process.env, { META_APP_SECRET_REFERENCE: "secret://test/meta", META_APP_ID: "123456789" });
  t.after(() => { for (const [key, value] of [["META_APP_SECRET_REFERENCE", before.secret], ["META_APP_ID", before.app]]) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const accepted = [], secret = "synthetic-coexistence-secret", route = { tenant_id: "test", connection_id: "test", provider: "META" };
  class TestModule {}
  Module({ controllers: [WebhookIngressController], providers: [
    { provide: DatabaseService, useValue: { resolveMetaWebhookRoute: async () => route,
      acceptMetaCoexistenceEvent: async (_route, value) => { accepted.push(value); return { id: "event", duplicate: false }; },
      acceptWebhookEvent: async () => assert.fail("history must never enter live admission") } },
    { provide: WebhookSecretService, useValue: { resolveHmac: async () => secret } },
    { provide: TenantDrainService, useValue: { wakeInbound: async () => {} } },
    { provide: RoutingConnectorsConfig, useValue: {} }, { provide: SecretProvisioningService, useValue: {} },
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, new FastifyAdapter({ bodyLimit: META_WEBHOOK_MAX_BYTES }), { logger: false, rawBody: true });
  t.after(() => app.close()); await app.init(); await app.getHttpAdapter().getInstance().ready();
  const value = { messaging_product: "whatsapp", metadata: { phone_number_id: "88888888", display_phone_number: "+12025550138" },
    history: [{ metadata: { phase: 0, chunk_order: 1, progress: 100 }, threads: [{ id: "12025550163", messages: [
      { id: "wamid.inert", from: "12025550163", timestamp: String(Math.floor(Date.now()/1000)-86400), type: "text", text: { body: "history" } },
    ] }] }] };
  const envelope = { object: "whatsapp_business_account", entry: [{ id: "77777777", changes: [{ field: "history", value }] }] };
  const inject = (body, signed = true) => { const payload = JSON.stringify(body); return app.inject({ method: "POST", url: "/webhooks/meta", payload,
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signed ? createHmac("sha256", secret).update(payload).digest("hex") : "0".repeat(64)}` } }); };
  assert.equal((await inject(envelope)).statusCode, 200); assert.equal(accepted.length, 1); assert.equal(accepted[0].unit.kind, "HISTORY");
  assert.equal((await inject(envelope, false)).statusCode, 401); assert.equal(accepted.length, 1);
  const mixed = structuredClone(envelope); mixed.entry[0].changes.push({ field: "history", value: { ...value, state_sync: [] } });
  assert.equal((await inject(mixed)).statusCode, 400); assert.equal(accepted.length, 1);
  const wrongField = structuredClone(envelope); wrongField.entry[0].changes[0].field = "messages";
  assert.equal((await inject(wrongField)).statusCode, 400); assert.equal(accepted.length, 1);
  const firstHash = accepted[0].sourceSha256;
  const rebatched = structuredClone(envelope), companion = structuredClone(value.history[0]); companion.metadata.chunk_order = 2;
  rebatched.entry[0].changes[0].value.history.push(companion);
  assert.equal((await inject(rebatched)).statusCode, 200); assert.equal(accepted[1].sourceSha256, firstHash);
  const changed = structuredClone(envelope); changed.entry[0].changes[0].value.history[0].threads[0].messages[0].text.body = "Changed same chunk";
  assert.equal((await inject(changed)).statusCode, 200); assert.notEqual(accepted.at(-1).sourceSha256, firstHash);
  for (const [field, shape, item] of [["smb_message_echoes", "message_echoes", { id: "wamid.echo", from: "12025550138", to: "12025550163", timestamp: String(Math.floor(Date.now()/1000)), type: "text", text: { body: "echo" } }],
    ["history", "messages", { id: "wamid.media", from: "12025550163", timestamp: String(Math.floor(Date.now()/1000)), type: "image", image: { id: "99999999" } }]]) {
    const batch = { object: envelope.object, entry: [{ id: "77777777", changes: [{ field, value: { messaging_product: "whatsapp", metadata: value.metadata, [shape]: [item] } }] }] };
    assert.equal((await inject(batch)).statusCode, 200); const original = accepted.at(-1).sourceSha256;
    batch.entry[0].changes[0].value[shape].push({ ...item, id: `${item.id}.companion` });
    const beforeBatch = accepted.length; assert.equal((await inject(batch)).statusCode, 200); assert.equal(accepted[beforeBatch].sourceSha256, original);
  }
});

test("the DEV webhook probe receives the control API's unknown-route response", async (t) => {
  class ProbeModule {}
  Module({
    controllers: [WebhookIngressController],
    providers: [
      { provide: DatabaseService, useValue: { resolveWahaWebhookRoute: async () => null } },
      { provide: WebhookSecretService, useValue: {} },
      { provide: TenantDrainService, useValue: {} },
      { provide: RoutingConnectorsConfig, useValue: {} },
      { provide: SecretProvisioningService, useValue: {} },
    ],
  })(ProbeModule);
  const app = await NestFactory.create(ProbeModule, new FastifyAdapter(), { logger: false, rawBody: true });
  t.after(() => app.close());
  await app.init();
  const response = await app.inject({
    method: "POST",
    url: `/webhooks/waha/${"0".repeat(48)}`,
    headers: { "content-type": "application/json" },
    payload: "{}",
  });
  assert.equal(response.statusCode, 404);
  assert.deepEqual(response.json(), {
    statusCode: 404,
    message: "Webhook route was not found",
    error: "Not Found",
  });
});

test("Meta HTTP ingress accepts signed 3 MB notifications with 200 and keeps rejection fences",async(t)=>{
  const previous=process.env.META_APP_SECRET_REFERENCE;
  const previousAppId=process.env.META_APP_ID;
  process.env.META_APP_SECRET_REFERENCE="secret://test/meta/app";
  process.env.META_APP_ID="123456789";
  t.after(()=>{if(previous===undefined)delete process.env.META_APP_SECRET_REFERENCE;else process.env.META_APP_SECRET_REFERENCE=previous;if(previousAppId===undefined)delete process.env.META_APP_ID;else process.env.META_APP_ID=previousAppId});
  const bootstrap=await readFile(new URL("../services/control-api/src/main.ts",import.meta.url),"utf8");
  assert.match(bootstrap,/bodyLimit:\s*META_WEBHOOK_MAX_BYTES/u);
  const secret="contract-test-app-secret";const accepted=new Set();const events=[];let wakes=0;let failAdmission=false;
  const route={tenant_id:"test-tenant",connection_id:"test-connection",provider:"META"};const lifecycleEvents=[];
  const lifecycleRoute={...route,hmac_secret_reference:"secret://test/meta/app",route_state:"ACTIVE",provider_session_id:"10000000-0000-4000-8000-000000000001",session_ownership_state:"ACTIVE",phone_number_id:"55500123456",waba_id:"77700123456",display_phone_number:"+12025550176",app_id:"123456789"};
  class TestModule {}
  Module({controllers:[WebhookIngressController],providers:[
    {provide:DatabaseService,useValue:{resolveWahaWebhookRoute:async()=>({...route,provider:"WAHA"}),resolveMetaWebhookRoute:async()=>route,resolveMetaLifecycleRoutes:async()=>[lifecycleRoute],acceptWebhookEvent:async(_route,event)=>{if(failAdmission)throw new Error("Synthetic durable admission failure");const duplicate=accepted.has(event.providerEventId);accepted.add(event.providerEventId);events.push(event);return{id:"event",duplicate}},acceptMetaLifecycleEvent:async(_route,event)=>{if(failAdmission)throw new Error("Synthetic durable admission failure");const duplicate=accepted.has(event.providerEventId);accepted.add(event.providerEventId);lifecycleEvents.push(event);return{id:"lifecycle-event",duplicate}}}},
    {provide:WebhookSecretService,useValue:{resolveHmac:async()=>secret}},
    {provide:TenantDrainService,useValue:{wakeInbound:async()=>{wakes++}}},
    {provide:RoutingConnectorsConfig,useValue:{}},
    {provide:SecretProvisioningService,useValue:{}},
  ]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter({bodyLimit:META_WEBHOOK_MAX_BYTES}),{logger:false,rawBody:true});
  t.after(()=>app.close());await app.init();await app.getHttpAdapter().getInstance().ready();
  const envelope={object:"whatsapp_business_account",entry:[{id:"77700123456",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{display_phone_number:"+12025550136",phone_number_id:"55500123456"},messages:[{id:"test-message",from:"12025550138",timestamp:String(Math.floor(Date.now()/1000)),type:"text",text:{body:"contract probe"}}]}}]}],padding:""};
  const base=JSON.stringify(envelope);const payload=JSON.stringify({...envelope,padding:"x".repeat(META_WEBHOOK_MAX_BYTES-Buffer.byteLength(base))});
  assert.equal(Buffer.byteLength(payload),3_000_000);
  const inject=(body,signature=createHmac("sha256",secret).update(body).digest("hex"))=>app.inject({method:"POST",url:"/webhooks/meta",headers:{"content-type":"application/json","x-hub-signature-256":`sha256=${signature}`},payload:body});
  for(const malformed of [null,[],"text",42]){
    const malformedPayload=JSON.stringify(malformed);
    assert.equal((await inject(malformedPayload)).statusCode,400,"Non-object Meta envelopes are client errors");
    assert.equal((await app.inject({method:"POST",url:`/webhooks/waha/${"a".repeat(32)}`,headers:{"content-type":"application/json","x-webhook-hmac-algorithm":"sha512"},payload:malformedPayload})).statusCode,400,"Non-object WAHA envelopes are client errors");
  }
  assert.equal(events.length,0);assert.equal(lifecycleEvents.length,0);assert.equal(wakes,0);
  delete process.env.META_APP_ID;
  assert.equal((await inject(payload)).statusCode,503);process.env.META_APP_ID="123456789";
  const first=await inject(payload);assert.equal(first.statusCode,200);assert.equal(first.json().count,1);
  const duplicate=await inject(payload);assert.equal(duplicate.statusCode,200);assert.equal(duplicate.json().duplicates,1);assert.equal(wakes,1);
  const errorBody=JSON.stringify({object:"whatsapp_business_account",entry:[{id:"private-waba-id",changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{display_phone_number:"+12025550136",phone_number_id:"55500123456"},errors:[{code:131000,error_subcode:2494010,type:"OAuthException",title:"private title",error_data:{details:"private message"}}]}}]}]});
  const providerError=await inject(errorBody);assert.equal(providerError.statusCode,200);assert.equal(providerError.json().count,1);assert.equal(wakes,2);
  const admittedError=events.find((event)=>event.eventType==="meta.error");assert.ok(admittedError);assert.equal(admittedError.payload.entry[0].changes[0].value.errors[0].code,131000);assert.equal(admittedError.payload.entry[0].changes[0].value.errors[0].error_subcode,2494010);assert.equal(JSON.stringify(admittedError).includes("private title"),false);assert.equal(JSON.stringify(admittedError).includes("private message"),false);assert.equal(JSON.stringify(admittedError).includes("private-waba-id"),false);
  process.env.META_APP_ID="123456789";
  const lifecycleBody=JSON.stringify({object:"whatsapp_business_account",entry:[{id:"77700123456",time:Math.floor(Date.now()/1000),changes:[{field:"account_update",value:{event:"DISABLED_UPDATE",ban_info:{waba_ban_state:"DISABLE"},phone_number:"12025550176"}}]}]});
  const lifecycle=await inject(lifecycleBody);assert.equal(lifecycle.statusCode,200);assert.equal(lifecycle.json().count,1);assert.equal(lifecycleEvents.length,1);
  assert.equal(lifecycleEvents[0].eventType,"meta.account.lifecycle.block");assert.equal(lifecycleEvents[0].payload.admission.kind,"BLOCK");assert.deepEqual(lifecycleEvents[0].payload.admission.reasons,["ACCOUNT_DISABLED"]);assert.equal(lifecycleEvents[0].payload.admission.phoneScope,"EXACT_DISPLAY");assert.equal(lifecycleEvents[0].payload.admission.asset.appId,"123456789");
  const malformed=JSON.stringify({object:"whatsapp_business_account",entry:[{id:"77700123456",time:Math.floor(Date.now()/1000),changes:[{field:"account_update",value:{event:"ACCOUNT_OFFBOARDED"}},{field:"account_update",value:{event:"DISABLED_UPDATE",ban_info:{waba_ban_state:"UNKNOWN"}}}]}]});
  const beforeMalformed=lifecycleEvents.length;assert.equal((await inject(malformed)).statusCode,400);assert.equal(lifecycleEvents.length,beforeMalformed);  assert.equal((await inject(payload,"0".repeat(64))).statusCode,401);
  assert.equal((await inject(JSON.stringify({...envelope,padding:envelope.padding+"x".repeat(META_WEBHOOK_MAX_BYTES)}))).statusCode,413);
  assert.equal((await inject(JSON.stringify({entry:[]}))).statusCode,400);
  failAdmission=true;
  const failed=await inject(base);assert.equal(failed.statusCode,500);assert.notEqual(failed.json().accepted,true);
  assert.equal(wakes,3);
  assert.equal(accepted.size,3);
});

test("Meta signed lifecycle HTTP batches preserve routing, rejection and retry boundaries",async(t)=>{
  const saved={secret:process.env.META_APP_SECRET_REFERENCE,app:process.env.META_APP_ID};
  process.env.META_APP_SECRET_REFERENCE="secret://test/meta/app";process.env.META_APP_ID="123456789";
  t.after(()=>{for(const [key,value] of [["META_APP_SECRET_REFERENCE",saved.secret],["META_APP_ID",saved.app]]){if(value===undefined)delete process.env[key];else process.env[key]=value}});
  const secret="synthetic-lifecycle-secret",appId="123456789",wabaId="77700123456",now=Math.floor(Date.now()/1000);
  const first={tenant_id:"tenant-a",connection_id:"connection-a",provider:"META",hmac_secret_reference:"secret://test/meta/app",route_state:"ACTIVE",provider_session_id:"10000000-0000-4000-8000-000000000001",session_ownership_state:"ACTIVE",phone_number_id:"55500123456",waba_id:wabaId,display_phone_number:"+12025550176",app_id:appId};
  const second={...first,tenant_id:"tenant-b",connection_id:"connection-b",provider_session_id:"10000000-0000-4000-8000-000000000002",phone_number_id:"55500123457",display_phone_number:"+12025550177"};
  let routes=[first,second],failConnection;const calls=[],lookups=[],wakes=[],durable=new Map();
  const accept=async(route,event)=>{if(route.connection_id===failConnection)throw new Error("Synthetic durable admission failure");const key=`${route.connection_id}:${event.providerEventId}`;const duplicate=durable.has(key);if(!duplicate)durable.set(key,event);calls.push({route,event,duplicate});return{id:key,duplicate}};
  class TestModule {}
  Module({controllers:[WebhookIngressController],providers:[
    {provide:DatabaseService,useValue:{resolveMetaWebhookRoute:async()=>first,resolveMetaLifecycleRoutes:async(waba,app)=>{lookups.push({waba,app});return waba===wabaId?routes:[]},acceptWebhookEvent:accept,acceptMetaLifecycleEvent:accept}},
    {provide:WebhookSecretService,useValue:{resolveHmac:async()=>secret}},
    {provide:TenantDrainService,useValue:{wakeInbound:async tenant=>{wakes.push(tenant)}}},
    {provide:RoutingConnectorsConfig,useValue:{}},{provide:SecretProvisioningService,useValue:{}},
  ]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter({bodyLimit:META_WEBHOOK_MAX_BYTES}),{logger:false,rawBody:true});
  t.after(()=>app.close());await app.init();await app.getHttpAdapter().getInstance().ready();
  const entry=(value,time=now,id=wabaId)=>({id,time,changes:[{field:"account_update",value}]});
  const body=(...entries)=>({object:"whatsapp_business_account",entry:entries});
  const inject=(envelope,badSignature=false)=>{const payload=JSON.stringify(envelope);return app.inject({method:"POST",url:"/webhooks/meta",headers:{"content-type":"application/json","x-hub-signature-256":`sha256=${badSignature?"0".repeat(64):createHmac("sha256",secret).update(payload).digest("hex")}`},payload})};
  const reset=()=>{calls.length=0;lookups.length=0;wakes.length=0;durable.clear();routes=[first,second];failConnection=undefined};
  await t.test("signature, configuration and whole-batch validation precede durable effects",async()=>{
    const valid=entry({event:"ACCOUNT_OFFBOARDED"});
    assert.equal((await inject(body(valid),true)).statusCode,401);assert.equal(lookups.length,0);
    delete process.env.META_APP_ID;assert.equal((await inject(body(valid))).statusCode,503);process.env.META_APP_ID=appId;
    assert.equal((await inject({...body(valid),object:"other"})).statusCode,400);
    for(const invalid of [entry({event:"DISABLED_UPDATE",ban_info:{waba_ban_state:"UNKNOWN"}}),entry({event:"ACCOUNT_DELETED",phone_number:"bad"},now,"88800123456"),entry({event:"PARTNER_APP_UNINSTALLED",waba_info:{waba_id:wabaId}}),entry({event:"PARTNER_ADDED"}),entry({event:"ACCOUNT_OFFBOARDED"},now+3600)]){
      assert.equal((await inject(body(valid,invalid))).statusCode,400);assert.equal(calls.length,0,"No first-unit write before all units validate");
    }
    assert.equal(wakes.length,0);reset();
  });
  await t.test("account-wide fanout and route-specific dedupe wake each tenant only once",async()=>{
    const envelope=body(entry({event:"ACCOUNT_OFFBOARDED"},now-10*86400));
    const result=await inject(envelope);assert.equal(result.statusCode,200);assert.equal(result.json().count,2);assert.deepEqual(wakes,["tenant-a","tenant-b"]);
    assert.deepEqual(calls.map(x=>x.event.payload.admission.asset.providerSessionId),[first.provider_session_id,second.provider_session_id]);
    assert.ok(calls.every(x=>x.event.eventType==="meta.account.lifecycle.block"&&x.event.payload.admission.phoneScope==="ACCOUNT"));
    const duplicate=await inject(envelope);assert.equal(duplicate.json().duplicates,2);assert.equal(wakes.length,2);reset();
  });
  await t.test("display phone selects verified display, never the Graph identifier",async()=>{
    assert.equal((await inject(body(entry({event:"ACCOUNT_DELETED",phone_number:"12025550176"})))).json().count,1);
    assert.equal(calls[0].route.connection_id,first.connection_id);assert.equal(calls[0].event.payload.admission.phoneScope,"EXACT_DISPLAY");reset();
    assert.equal((await inject(body(entry({event:"ACCOUNT_DELETED",phone_number:first.phone_number_id})))).json().count,2);
    assert.ok(calls.every(x=>x.event.payload.admission.phoneScope==="UNRESOLVED_DISPLAY"&&x.event.eventType==="meta.account.lifecycle.block"));reset();
    routes=[first,{...second,display_phone_number:first.display_phone_number}];
    assert.equal((await inject(body(entry({event:"ACCOUNT_RECONNECTED",phone_number:first.display_phone_number})))).json().count,2);
    assert.ok(calls.every(x=>x.event.payload.admission.kind==="RECOVERY"&&x.event.eventType==="meta.account.lifecycle.observation"));reset();
  });
  await t.test("portfolio-addressed partner events use customer WABA and uninstall applies only to configured app",async()=>{
    for(const [event,partnerApp,eventType] of [["PARTNER_REMOVED",undefined,"block"],["PARTNER_ADDED",undefined,"recovery"],["PARTNER_APP_UNINSTALLED",appId,"block"],["PARTNER_APP_UNINSTALLED","987654321","observation"]]){
      const value={event,waba_info:{waba_id:wabaId,...(partnerApp?{partner_app_id:partnerApp}:{})}};
      assert.equal((await inject(body(entry(value,now,"99900123456")))).json().count,2);
      assert.deepEqual(lookups,[{waba:wabaId,app:appId}]);assert.ok(calls.every(x=>x.event.eventType===`meta.account.lifecycle.${eventType}`));reset();
    }
  });
  await t.test("coexistence removal routes its account and exact display phone with optional disconnect details",async()=>{
    for(const details of [{},{disconnection_info:{reason:"PRIMARY_INACTIVITY",initiated_by:"SYSTEM"}}]){
      const value={event:"PARTNER_REMOVED",phone_number:"12025550176",...details};
      const envelope=body(entry(value));const result=await inject(envelope);
      assert.equal(result.statusCode,200);assert.equal(result.json().count,1);
      assert.deepEqual(lookups,[{waba:wabaId,app:appId}]);assert.equal(calls[0].route.connection_id,first.connection_id);
      assert.equal(calls[0].event.eventType,"meta.account.lifecycle.block");
      assert.equal(calls[0].event.payload.admission.phoneScope,"EXACT_DISPLAY");
      assert.deepEqual(calls[0].event.payload.admission.reasons,["PARTNER_REMOVED"]);
      assert.equal((await inject(envelope)).json().duplicates,1);assert.deepEqual(wakes,[first.tenant_id]);reset();
      assert.equal((await inject(body(entry({...value,waba_info:{waba_id:wabaId}},now,"99900123456")))).json().count,1);
      assert.deepEqual(lookups,[{waba:wabaId,app:appId}]);assert.equal(calls[0].route.connection_id,first.connection_id);reset();
    }
  });
  await t.test("coexistence unresolved phones retain account holds and unknown accounts remain unrouted",async()=>{
    for(const phone of [first.phone_number_id,first.display_phone_number]){
      if(phone===first.display_phone_number)routes=[first,{...second,display_phone_number:phone}];
      assert.equal((await inject(body(entry({event:"PARTNER_REMOVED",phone_number:phone})))).json().count,2);
      assert.ok(calls.every(call=>call.event.eventType==="meta.account.lifecycle.block"&&call.event.payload.admission.phoneScope==="UNRESOLVED_DISPLAY"));reset();
    }
    const result=await inject(body(entry({event:"PARTNER_REMOVED",phone_number:first.display_phone_number},now,"88800123456")));
    assert.equal(result.statusCode,200);assert.equal(result.json().unrouted,1);assert.equal(calls.length,0);reset();
  });
  await t.test("malformed removal variants reject the whole signed batch before admission",async()=>{
    const coexistence={event:"PARTNER_REMOVED",phone_number:first.display_phone_number};
    const invalidValues=[
      ...[null,{},[],"invalid",{waba_id:"bad"}].map(waba_info=>({...coexistence,waba_info})),
      {event:"PARTNER_REMOVED"},{...coexistence,phone_number:"bad"},
      ...["PARTNER_ADDED","PARTNER_APP_INSTALLED","PARTNER_APP_UNINSTALLED","PARTNER_UNKNOWN"].map(event=>({...coexistence,event})),
    ];
    for(const value of invalidValues){
      assert.equal((await inject(body(entry(coexistence),entry(value)))).statusCode,400);
      assert.equal(calls.length,0);assert.equal(wakes.length,0);reset();
    }
  });
  await t.test("ambiguous generations reject without admission and valid unknown account remains unrouted",async()=>{
    routes=[first,{...first,provider_session_id:second.provider_session_id}];
    assert.equal((await inject(body(entry({event:"ACCOUNT_OFFBOARDED"})))).statusCode,400);assert.equal(calls.length,0);reset();
    const result=await inject(body(entry({event:"ACCOUNT_OFFBOARDED"},now,"88800123456")));assert.equal(result.statusCode,200);assert.equal(result.json().unrouted,1);assert.equal(calls.length,0);reset();
  });
  await t.test("mixed messages retain existing units and a partial database failure retries idempotently",async()=>{
    const message={id:wabaId,changes:[{field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:first.phone_number_id},messages:[{id:"synthetic-message",timestamp:String(now),from:"15550009999",type:"text",text:{body:"Synthetic message"}}]}}]};
    const mixed=body(message,entry({event:"ACCOUNT_OFFBOARDED"}));
    const result=await inject(mixed);assert.equal(result.statusCode,200);assert.equal(result.json().count,3);assert.equal(calls[0].event.eventType,"messages");assert.deepEqual(wakes,["tenant-a","tenant-b"]);reset();
    const envelope=body(entry({event:"ACCOUNT_OFFBOARDED"}));failConnection=second.connection_id;
    const failed=await inject(envelope);assert.equal(failed.statusCode,500);assert.notEqual(failed.json().accepted,true);assert.equal(durable.size,1);
    failConnection=undefined;const retry=await inject(envelope);assert.equal(retry.json().duplicates,1);assert.equal(retry.json().count,1);assert.equal(durable.size,2);
  });
});

test("signed messages HTTP projection preserves account context without rewriting old events",async(t)=>{
  const saved={secret:process.env.META_APP_SECRET_REFERENCE,app:process.env.META_APP_ID};
  process.env.META_APP_SECRET_REFERENCE="secret://test/meta/app";process.env.META_APP_ID="123456789";
  t.after(()=>{for(const [key,value] of [["META_APP_SECRET_REFERENCE",saved.secret],["META_APP_ID",saved.app]]){if(value===undefined)delete process.env[key];else process.env[key]=value}});
  const secret="synthetic-identity-secret",phoneNumberId="55500123456",wabaId="77700123456",now=String(Math.floor(Date.now()/1000));
  const asset={providerSessionId:"10000000-0000-4000-8000-000000000001",phoneNumberId,wabaId};
  const route={tenant_id:"20000000-0000-4000-8000-000000000001",connection_id:"30000000-0000-4000-8000-000000000001",provider:"META",hmac_secret_reference:"secret://test/meta/app"};
  const digest=value=>createHash("sha256").update(JSON.stringify(value)).digest("hex"),stored=new Map(),inserts=[];let wakes=0,pausedRoute=false,pausedProof=true,pausedLookups=0;
  // Real DatabaseService duplicate checks and source-evidence producer. Only
  // SQL transport is simulated here; canonical signed HTTP -> real DatabaseService
  // -> PostgreSQL separately proves ordinary and identity account admission/denial.
  const database=Object.create(DatabaseService.prototype);
  // This SQL-transport fixture owns no PostgreSQL pool.
  database.onModuleDestroy=async()=>{};
  database.resolveMetaWebhookRoute=async key=>!pausedRoute&&key===phoneNumberId?route:undefined;
  database.resolveMetaIdentityWebhookRoute=async key=>{pausedLookups++;return pausedRoute&&key===phoneNumberId?route:undefined;};
  database.withTenant=async(tenant,work)=>{assert.equal(tenant,route.tenant_id);return work({query:async(sql,values=[])=>{
    if(sql.startsWith("SELECT id,event_type,payload_sha256 FROM event_inbox")){const found=stored.get(values[3]);return{rows:found?[found]:[],rowCount:found?1:0};}
    if(sql.startsWith("SELECT * FROM app.begin_webhook_admission")){
      const found=stored.get(values[2]);
      if(found)return{rows:[{tenant_active:true,duplicate_id:found.id,duplicate_event_type:found.event_type,duplicate_payload_sha256:found.payload_sha256}],rowCount:1};
      if(pausedRoute)assert.equal(values[7],true,"Paused route lock requires an identity marker");
      return{rows:[{tenant_active:true,duplicate_id:null,connection_provider:"META",connection_engine:"CLOUD_API",connection_state:"WORKING",heartbeat_due:true,
        route_count:1,route_state:pausedRoute?"PAUSED":"ACTIVE",session_count:1,session_id:asset.providerSessionId,session_state:"WORKING",opaque_session_id:phoneNumberId,waba_id:wabaId}],rowCount:1};
    }
    if(sql.startsWith("SELECT app.resolve_meta_identity_source_asset")){
      assert.deepEqual([values[0],values[1],values[3]],[route.connection_id,phoneNumberId,process.env.META_APP_ID]);
      if(pausedRoute){assert.equal(values[2],wabaId);return{rows:[{resolution:pausedProof&&values[3]==="123456789"?{asset,attributed:true}:null}],rowCount:1};}
      assert(["88800123456",null].includes(values[2]));return{rows:[{resolution:null}],rowCount:1};
    }
    if(sql.startsWith("INSERT INTO event_inbox")){
      const event={id:`event-${inserts.length}`,providerEventId:values[3],eventType:values[4],payload:values[5],payloadSha256:values[6],asset:values[7],change:values[8],transition:values[9],routing:values[10]};
      inserts.push(event);stored.set(event.providerEventId,{id:event.id,event_type:event.eventType,payload_sha256:event.payloadSha256});return{rows:[{id:event.id}],rowCount:1};
    }
    if(sql.startsWith("UPDATE connections SET last_provider_event_at"))return{rows:[],rowCount:1};
    throw new Error("Unexpected identity HTTP SQL fixture statement: "+sql);
  }})};
  class TestModule {}
  Module({controllers:[WebhookIngressController],providers:[
    {provide:DatabaseService,useValue:database},{provide:WebhookSecretService,useValue:{resolveHmac:async()=>secret}},
    {provide:TenantDrainService,useValue:{wakeInbound:async()=>{wakes++}}},{provide:RoutingConnectorsConfig,useValue:{}},{provide:SecretProvisioningService,useValue:{}}
  ]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter({bodyLimit:META_WEBHOOK_MAX_BYTES}),{logger:false,rawBody:true});
  t.after(()=>app.close());await app.init();await app.getHttpAdapter().getInstance().ready();
  const value=message=>({messaging_product:"whatsapp",metadata:{phone_number_id:phoneNumberId},messages:[message]});
  const envelope=(message,id=wabaId)=>({object:"whatsapp_business_account",entry:[{id,changes:[{field:"messages",value:value(message)}]}]});
  const inject=(body,valid=true)=>{const payload=JSON.stringify(body);return app.inject({method:"POST",url:"/webhooks/meta",headers:{"content-type":"application/json","x-hub-signature-256":`sha256=${valid?createHmac("sha256",secret).update(payload).digest("hex"):"0".repeat(64)}`},payload})};
  const system=(id,type="user_changed_user_id")=>({id,type:"system",timestamp:now,...(type==="user_changed_number"?{from:"12025550138"}:{}),
    system:type==="user_changed_number"?{type,wa_id:"12025550163",user_id:"SA.current"}:{type,previous_user_id:"SA.previous",user_id:"SA.current"}});
  for(const type of ["user_changed_user_id","user_changed_number"]){
    const message=system(`identity-${type}`,type),body=envelope(message),before=inserts.length;
    assert.equal((await inject(body)).statusCode,200);assert.equal(inserts.length,before+1);
    const event=inserts.at(-1);assert.equal(event.payload.entry[0].id,wabaId);assert.deepEqual(event.asset,asset);
    assert.equal(event.payloadSha256,digest(event.payload));assert(event.transition);assert(event.change);
    assert.deepEqual(event.transition,metaDirectTransitionEvidence(event.payload,event.payloadSha256,asset));
    assert.deepEqual(event.change,metaDirectIdentityChangeEvidence(event.payload,event.payloadSha256));
    assert.equal((await inject(body)).json().duplicates,1);assert.equal(inserts.length,before+1,"Same signed event does not create new evidence");
    const companion={id:`companion-${type}`,from:"12025550138",timestamp:now,type:"text",text:{body:"companion"}};
    const rebatch={...body,padding:"ignored batch metadata",entry:[{...body.entry[0],time:Number(now),changes:[{field:"messages",value:{...value(message),messages:[message,companion]}}]}]};
    const rebatchResponse=await inject(rebatch);assert.equal(rebatchResponse.statusCode,200);assert.equal(rebatchResponse.json().duplicates,1);assert.equal(rebatchResponse.json().count,1);
    assert.equal(inserts.length,before+2,"A different companion only adds its own unit; identity evidence remains the original duplicate");
  }
  for(const [label,id] of [["foreign","88800123456"],["missing",null],["malformed",{bad:true}]]){
    const body=envelope(system(`identity-${label}`),id);if(label==="missing")delete body.entry[0].id;
    assert.equal((await inject(body)).statusCode,200);
    const event=inserts.at(-1);assert.equal(event.transition,null,label+" signed account context cannot mint a transition");assert(event.change,"Producer computes a marker; actual PG independently rejects the unavailable account pin");
  }
  const ordinary={id:"ordinary-projection",from:"12025550138",timestamp:now,type:"text",text:{body:"ordinary"}};
  assert.equal((await inject(envelope(ordinary))).statusCode,200);
  const ordinaryPayload={entry:[{id:wabaId,changes:[{field:"messages",value:value(ordinary)}]}]};
  assert.deepEqual(inserts.at(-1).payload,ordinaryPayload);assert.equal(inserts.at(-1).payloadSha256,digest(ordinaryPayload));
  assert.equal(inserts.at(-1).routing.category,"PRIMARY_MESSAGE");assert.equal(inserts.at(-1).routing.payloadSha256,digest(ordinaryPayload));
  assert.equal(inserts.at(-1).routing.providerSessionId,asset.providerSessionId);
  assert.equal((await inject(envelope(ordinary,"88800123456"))).statusCode,409,"Changed signed account context conflicts with the original ordinary source hash");
  const beforeBad=inserts.length,wakesBeforeBad=wakes;
  assert.equal((await inject(envelope(system("identity-bad-signature")),false)).statusCode,401);assert.equal(inserts.length,beforeBad);assert.equal(wakes,wakesBeforeBad);
  const historic=system("identity-old-projection"),legacyPayload={entry:[{changes:[{field:"messages",value:value(historic)}]}]};
  const legacyRow={id:"retained-old-event",event_type:"messages",payload_sha256:digest(legacyPayload)};stored.set(historic.id,legacyRow);
  assert.equal((await inject(envelope(historic))).statusCode,409,"New account-bearing projection cannot reinterpret the old same-key event");
  assert.deepEqual(stored.get(historic.id),legacyRow);assert.equal(inserts.length,beforeBad);assert.equal(wakes,wakesBeforeBad);
  pausedRoute=true;
  const ignored=inserts.length,ignoredWakes=wakes;
  for(const item of [{...ordinary,id:"paused-ordinary"},{...ordinary,id:"paused-stale-ordinary",timestamp:"0"},{id:"paused-malformed-ordinary",type:"unsupported",timestamp:"invalid"}]){
    const response=await inject(envelope(item));assert.equal(response.statusCode,200);assert.equal(response.json().count,0);
  }
  assert.equal(pausedLookups,0,"Ordinary traffic cannot consult paused safety routing");
  assert.equal(inserts.length,ignored);assert.equal(wakes,ignoredWakes);
  const marker=system("paused-identity");assert.equal((await inject(envelope(marker))).json().count,1);
  assert.equal(inserts.length,ignored+1);assert.equal(inserts.at(-1).routing,null);assert.deepEqual(inserts.at(-1).asset,asset);
  assert.equal(pausedLookups,1,"Only the signed safety unit uses paused routing");
  const settled=inserts.length,settledWakes=wakes;
  assert.equal((await inject(envelope(system("paused-bad-signature")),false)).statusCode,401);
  assert.equal((await inject(envelope({...system("paused-stale-marker"),timestamp:String(Number(now)-8*86400)}))).statusCode,401);
  const wrongPhone=envelope(system("paused-wrong-phone"));wrongPhone.entry[0].changes[0].value.metadata.phone_number_id="999999999";
  assert.equal((await inject(wrongPhone)).json().count,0);
  pausedProof=false;assert.equal((await inject(envelope(system("paused-untrusted-source")))).statusCode,404);pausedProof=true;
  process.env.META_APP_ID="999999999";
  try{assert.equal((await inject(envelope(system("paused-wrong-app")))).statusCode,404);}finally{process.env.META_APP_ID="123456789";}
  assert.equal(inserts.length,settled);assert.equal(wakes,settledWakes,"Denied paused probes dispatch no inbound work");

});


test("signed routing HTTP admission isolates passive traffic and durably fences malformed neighbors in either order",async(t)=>{
  const saved={app:process.env.META_APP_ID,secret:process.env.META_APP_SECRET_REFERENCE};
  process.env.META_APP_ID="123456789";process.env.META_APP_SECRET_REFERENCE="secret://test/meta/app";
  t.after(()=>{for(const [key,value] of [["META_APP_ID",saved.app],["META_APP_SECRET_REFERENCE",saved.secret]]){if(value===undefined)delete process.env[key];else process.env[key]=value}});
  const secret="synthetic-routing-secret",account="77700123456",phone="55500123456",now=String(Math.floor(Date.now()/1000));
  const first={tenant_id:"tenant-a",connection_id:"connection-a",provider:"META",hmac_secret_reference:process.env.META_APP_SECRET_REFERENCE,provider_session_id:"10000000-0000-4000-8000-000000000001",phone_number_id:phone,account_id:account};
  const second={...first,tenant_id:"tenant-b",connection_id:"connection-b",provider_session_id:"10000000-0000-4000-8000-000000000002",phone_number_id:"55500123457"};
  const calls=[],lookups=[],wakes=[],durable=new Map(),templateCalls=[];let routes=[first,second],failTemplate=false;
  const accept=async(route,event)=>{const key=route.connection_id+":"+event.providerEventId;const duplicate=durable.has(key);if(!duplicate)durable.set(key,event);calls.push({route,event,duplicate});return{id:key,duplicate}};
  class TestModule{}
  Module({controllers:[WebhookIngressController],providers:[
    {provide:DatabaseService,useValue:{resolveMetaRoutingRoutes:async(a,p,app,ref)=>{lookups.push({a,p,app,ref});return a===account?routes.filter(r=>!p||r.phone_number_id===p):[]},resolveMetaWebhookRoute:async()=>first,acceptMetaRoutingEvent:accept,acceptWebhookEvent:accept,
      resolveMetaLifecycleRoutes:async a=>a===account?[first]:[],
      withTenant:async(tenant,work)=>{assert.equal(tenant,first.tenant_id);return work({query:async(sql,args)=>{
        assert.match(sql,/^SELECT app\.invalidate_meta_template_account\(/u);templateCalls.push(args);
        if(failTemplate)throw new Error("Synthetic template admission unavailable");
        return{rows:[{value:{accepted:true,duplicate:false}}]};
      }})}}},
    {provide:WebhookSecretService,useValue:{resolveHmac:async()=>secret}},{provide:TenantDrainService,useValue:{wakeInbound:async id=>wakes.push(id)}},
    {provide:RoutingConnectorsConfig,useValue:{}},{provide:SecretProvisioningService,useValue:{}}
  ]})(TestModule);
  const app=await NestFactory.create(TestModule,new FastifyAdapter({bodyLimit:META_WEBHOOK_MAX_BYTES}),{logger:false,rawBody:true});
  t.after(()=>app.close());await app.init();await app.getHttpAdapter().getInstance().ready();
  const message={id:"synthetic-message",from:"15550009999",timestamp:now,type:"text",text:{body:"Synthetic message"}};
  const passive={field:"standby",value:{messaging_product:"whatsapp",metadata:{phone_number_id:phone},standby:{messages:[message]}}};
  const ordinary={field:"messages",value:{messaging_product:"whatsapp",metadata:{phone_number_id:phone},messages:[message]}};
  const body=(...changes)=>({object:"whatsapp_business_account",entry:[{id:account,changes}]});
  const inject=(envelope,bad=false)=>{const payload=JSON.stringify(envelope);return app.inject({method:"POST",url:"/webhooks/meta",headers:{"content-type":"application/json","x-hub-signature-256":`sha256=${bad?"0".repeat(64):createHmac("sha256",secret).update(payload).digest("hex")}`},payload})};
  const reset=()=>{calls.length=0;lookups.length=0;wakes.length=0;durable.clear();templateCalls.length=0;failTemplate=false;routes=[first,second]};
  assert.equal((await inject(body(passive),true)).statusCode,401);assert.equal(calls.length,0);assert.equal(lookups.length,0);
  const mixed=await inject(body(ordinary,passive));assert.equal(mixed.statusCode,200);assert.equal(mixed.json().count,2);
  assert.deepEqual(calls.map(c=>c.event.eventType),["meta.routing.passive","messages"]);
  assert.equal(calls[0].event.payload.entry[0].changes[0].value.messages,undefined);
  assert.equal(calls[0].event.evidence.category,"STANDBY_MESSAGE");assert.equal(calls[1].event.metaRoutingEvidence.category,"PRIMARY_MESSAGE");
  assert.equal((await inject(body(ordinary,passive))).json().duplicates,2);reset();
  for(const changes of [[{field:"messages",value:null},passive],[passive,{field:"messages",value:null}]]){
    assert.equal((await inject(body(...changes))).statusCode,400);assert.equal(calls.length,1);assert.equal(calls[0].event.eventType,"meta.routing.passive");reset();
  }
  // Independent safety families survive a signed template failure in either
  // entry order; ordinary work is still rejected. This exercises the real
  // template parser/admission helper through the existing HTTP controller.
  const templateChange={field:"message_template_status_update",value:{event:"PAUSED",message_template_id:123456789}};
  const templateEntry={id:account,changes:[templateChange]};
  const invalidTemplateEntry={...templateEntry,id:"invalid-account"};
  const routingEntry={id:account,changes:[passive,ordinary]};
  for(const entries of [[invalidTemplateEntry,routingEntry],[routingEntry,invalidTemplateEntry]]){
    assert.equal((await inject({object:"whatsapp_business_account",entry:entries})).statusCode,400);
    assert.deepEqual(calls.map(c=>c.event.eventType),["meta.routing.passive"]);
    assert.equal(calls[0].event.evidence.category,"STANDBY_MESSAGE");assert.deepEqual(wakes,[first.tenant_id]);
    assert.equal(templateCalls.length,0);reset();
  }
  for(const entries of [[templateEntry,routingEntry],[routingEntry,templateEntry]]){
    failTemplate=true;
    assert.equal((await inject({object:"whatsapp_business_account",entry:entries})).statusCode,500);
    assert.equal(templateCalls.length,1);assert.deepEqual(calls.map(c=>c.event.eventType),["meta.routing.passive"]);
    assert.deepEqual(wakes,[first.tenant_id]);reset();
  }
  const signedMixed={object:"whatsapp_business_account",entry:[templateEntry,routingEntry]};
  assert.equal((await inject(signedMixed,true)).statusCode,401);
  assert.equal(templateCalls.length,0);assert.equal(lookups.length,0);assert.equal(calls.length,0);assert.equal(wakes.length,0);
  const validMixed=await inject(signedMixed);assert.equal(validMixed.statusCode,200);assert.equal(validMixed.json().count,3);
  assert.equal(templateCalls.length,1);assert.deepEqual(calls.map(c=>c.event.eventType),["meta.routing.passive","messages"]);
  reset();
  for(const malformed of [{...passive,value:{...passive.value,standby:null}},{field:"standby",value:null}]){
    const response=await inject(body(malformed));assert.equal(response.statusCode,200);assert.equal(calls.length,malformed.value?1:2);
    assert.ok(calls.every(c=>c.event.eventType==="meta.routing.unresolved"&&c.event.evidence.peer===undefined&&c.event.payload.redacted===true));reset();
  }
  for(const type of ["control_taken","control_passed"]){
    const handover={field:"messaging_handovers",value:{messaging_product:"whatsapp",recipient:{phone_number_id:phone},sender:{user_id:"SA.unsupported"},type,timestamp:now}};
    assert.equal((await inject(body(handover))).statusCode,200);assert.equal(calls.length,1);assert.equal(calls[0].event.evidence.category,"UNRESOLVED_ROUTING");assert.equal(calls[0].event.evidence.peer,undefined);reset();
  }
  const wrongObject=await inject({...body(passive),object:"other"});assert.equal(wrongObject.statusCode,200);assert.equal(calls[0].event.evidence.category,"UNRESOLVED_ROUTING");reset();
  const foreign=body(passive);foreign.entry[0].id="77700123457";assert.equal((await inject(foreign)).json().unrouted,1);assert.equal(calls.length,0);reset();
  routes=[first,{...first,provider_session_id:second.provider_session_id}];assert.equal((await inject(body(passive))).statusCode,400);assert.equal(calls.length,0);
});
