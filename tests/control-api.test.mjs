import assert from "node:assert/strict";
import test from "node:test";
import timers from "node:timers/promises";
import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from "../services/control-api/node_modules/@nestjs/common/index.js";
import { METHOD_METADATA, MODULE_METADATA } from "../services/control-api/node_modules/@nestjs/common/constants.js";
import { MetadataScanner, Reflector } from "../services/control-api/node_modules/@nestjs/core/index.js";
import { signServiceJwt } from "../services/connector-worker/dist/packages/core/src/service-auth.js";
import { AppModule } from "../services/control-api/dist/app.module.js";
import { API_KEY_SCOPES } from "../services/connector-worker/dist/packages/core/src/developer-api.js";
import { API_KEY_ROUTE, ApiKeyRoute } from "../services/control-api/dist/api-key.js";
import { CaseWorkspaceHealthConfig } from "../services/control-api/dist/case-workspace-health.config.js";
import { CaseWorkspaceHealthWorker } from "../services/control-api/dist/case-workspace-health.worker.js";
import { PUBLIC_ROUTE } from "../services/control-api/dist/auth.guard.js";
import { HealthController } from "../services/control-api/dist/health.controller.js";
import { TenantHealthController } from "../services/control-api/dist/tenant-health.controller.js";
import { GroupsController } from "../services/control-api/dist/groups.controller.js";
import { MetaGroupsController } from "../services/control-api/dist/meta-groups.controller.js";
import { PermissionGuard, Requires, RequiresBindingDelegation } from "../services/control-api/dist/permission.guard.js";
import { tenantPermissions } from "../services/control-api/dist/rbac.js";
import { ServiceAuthService } from "../services/control-api/dist/service-auth.service.js";
import { SessionController } from "../services/control-api/dist/session.controller.js";
import { WahaAuthorizationController } from "../services/control-api/dist/waha-authorization.controller.js";
import { WebhookIngressController } from "../services/control-api/dist/webhook-ingress.controller.js";
import { WebhookSecretResolutionError, WebhookSecretService } from "../services/control-api/dist/webhook-secret.service.js";
import { verifyProviderHmac } from "../services/control-api/dist/webhook-security.js";
import { ZammadInternalController } from "../services/control-api/dist/zammad-internal.controller.js";

function permissionContext(controller, handler, principal) {
  return {
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({ getRequest: () => ({ principal }) }),
  };
}

test("the permission guard denies a route without authorization metadata", () => {
  const guard = new PermissionGuard(new Reflector());
  const context = permissionContext(class UnmarkedController {}, () => {}, { role: "tenant_owner" });
  assert.throws(() => guard.canActivate(context), error =>
    error instanceof ForbiddenException && error.getStatus() === 403);
});

test("the permission guard allows explicit public metadata on a handler or controller", () => {
  const guard = new PermissionGuard(new Reflector());
  assert.equal(guard.canActivate(permissionContext(HealthController, HealthController.prototype.live)), true);
  assert.equal(guard.canActivate(permissionContext(SessionController, SessionController.prototype.session)), true);
});

test("the permission guard enforces a controller's required permission", () => {
  const guard = new PermissionGuard(new Reflector());
  const { qr } = WahaAuthorizationController.prototype;
  assert.equal(guard.canActivate(permissionContext(WahaAuthorizationController, qr, { role: "tenant_owner" })), true);
  assert.throws(() => guard.canActivate(permissionContext(WahaAuthorizationController, qr, { role: "agent" })), ForbiddenException);
  assert.throws(() => guard.canActivate(permissionContext(WahaAuthorizationController, qr)), ForbiddenException);
});

test("scoped permission denial is fail-closed and emits one tenant audit event", async () => {
  const userId = "20000000-0000-4000-8000-000000000001";
  const events = [];
  const platform = [];
  const database = {
    recordPlatformSecurityAudit: async input => platform.push(input),
    withTenant: async (tenant, operation) => operation({
      query: async (sql, values) => events.push({ tenant, sql, values }),
    }),
  };
  class Probe { bind() {} }
  RequiresBindingDelegation("requestedBinding")(Probe.prototype, "bind", Object.getOwnPropertyDescriptor(Probe.prototype, "bind"));
  const guard = new PermissionGuard(new Reflector(), database);
  const request = {
    id: "scoped-rbac-denial",
    principal: {
      tenantId,
      userId,
      role: "agent",
      scopedCapabilities: [{ scope: "TEAM", scopeId: "team-a", permissions: ["team:write"] }],
    },
    params: { teamId: "team-b" },
    query: { scope_id: "team-a" },
    body: { scope: "TEAM", scope_id: ["team-a"], user_id: userId, role_id: "30000000-0000-4000-8000-000000000001" },
  };
  const context = {
    ...permissionContext(Probe, Probe.prototype.bind),
    switchToHttp: () => ({ getRequest: () => request }),
  };
  await assert.rejects(() => guard.canActivate(context), ForbiddenException);
  assert.deepEqual(platform, []);
  assert.equal(events.length, 1);
  assert.equal(events[0].tenant, tenantId);
  assert.match(events[0].sql, /INSERT INTO audit_events/u);
  const { values } = events[0];
  assert.deepEqual(values.slice(0, 6), [
    tenantId, "USER", userId, "permission.denied", "authorization", "route",
  ]);
  assert.deepEqual(values.slice(-9), [
    null, request.id, request.id, null, null, "DENIED", "permission_denied", "control_api", null,
  ]);
  assert.doesNotMatch(JSON.stringify(values), /team-[ab]/u);
});

test("ordinary routes never promote a scoped grant or mix staff and API key authority", () => {
  class Probe { staff() {} key() {} }
  const { staff, key } = Probe.prototype;
  Requires("team:write")(Probe.prototype, "staff", Object.getOwnPropertyDescriptor(Probe.prototype, "staff"));
  ApiKeyRoute("group:read")(Probe.prototype, "key", Object.getOwnPropertyDescriptor(Probe.prototype, "key"));
  const guard = new PermissionGuard(new Reflector());
  const request = {
    principal: {
      role: "agent",
      scopedCapabilities: [{ scope: "TENANT", scopeId: null, permissions: ["team:write"] }],
    },
    apiKey: { scopes: ["group:read"] },
  };
  const context = handler => ({
    ...permissionContext(Probe, handler),
    switchToHttp: () => ({ getRequest: () => request }),
  });
  assert.throws(() => guard.canActivate(context(staff)), ForbiddenException);
  assert.equal(guard.canActivate(context(key)), true);
  request.principal.role = "tenant_admin";
  request.apiKey.scopes = [];
  assert.equal(guard.canActivate(context(staff)), true);
  assert.throws(() => guard.canActivate(context(key)), ForbiddenException);
  request.principal.role = "unknown";
  assert.throws(() => guard.canActivate(context(staff)), ForbiddenException);
});

test("only tenant administrators can access group invite links through the control API", () => {
  const guard = new PermissionGuard(new Reflector());
  for (const [controller, methods] of [
    [GroupsController, ["groupInviteCapability", "groupInviteLink", "resetGroupInviteLink"]],
    [MetaGroupsController, ["inviteLink", "resetInviteLink"]],
  ]) {
    for (const method of methods) {
      const handler = controller.prototype[method];
      assert.equal(typeof handler, "function", method);
      for (const role of ["tenant_owner", "tenant_admin"]) {
        assert.equal(guard.canActivate(permissionContext(controller, handler, { role })), true);
      }
      for (const role of ["supervisor", "agent", "auditor"]) {
        assert.throws(() => guard.canActivate(permissionContext(controller, handler, { role })), ForbiddenException);
      }
    }
  }
});

test("group summary projection keeps the group:read role boundary", () => {
  const guard = new PermissionGuard(new Reflector());
  const handler = GroupsController.prototype.list;
  for (const role of ["tenant_owner", "tenant_admin", "supervisor", "agent", "auditor"])
    assert.equal(guard.canActivate(permissionContext(GroupsController, handler, { role })), true);
  assert.throws(
    () => guard.canActivate(permissionContext(GroupsController, handler, undefined)),
    ForbiddenException,
  );
});

test("every registered control API route declares a tenant permission or explicitly skips tenant auth", () => {
  const reflector = new Reflector();
  const scanner = new MetadataScanner();
  const controllers = reflector.get(MODULE_METADATA.CONTROLLERS, AppModule);
  const permissionKey = Requires("connection:read").KEY;
  assert.ok(controllers?.length, "AppModule must register controllers");
  const invalid = [];
  let routeCount = 0;

  for (const controller of controllers) {
    for (const method of scanner.getAllMethodNames(controller.prototype)) {
      const handler = controller.prototype[method];
      if (reflector.get(METHOD_METADATA, handler) === undefined) continue;
      routeCount++;
      const targets = [handler, controller];
      const permission = reflector.getAllAndOverride(permissionKey, targets);
      const skipTenantAuth = reflector.getAllAndOverride(PUBLIC_ROUTE, targets) === true;
      // A customer API route has a key scope instead of a staff permission, never both.
      const scope = reflector.getAllAndOverride(API_KEY_ROUTE, targets);
      const valid = scope !== undefined ? permission === undefined && !skipTenantAuth && API_KEY_SCOPES.includes(scope) : skipTenantAuth ? permission === undefined : tenantPermissions.includes(permission);
      if (!valid) invalid.push(`${controller.name}.${method}`);
    }
  }

  assert.ok(routeCount, "Expected to discover HTTP handlers");
  assert.deepEqual(invalid, [], "Expected one valid authorization policy per route");
});

const secret="zammad-service-test-secret-at-least-32-bytes";
const tenantId="10000000-0000-4000-8000-000000000001";
const instanceId="11000000-0000-4000-8000-000000000001";
const secretReference=`secret://tenants/${tenantId}/zammad/service`;

test("tenant health reports case workspace freshness at three configured intervals", async (t) => {
  const checkedAt = new Date("2026-10-16T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now: checkedAt });
  const controller = new TenantHealthController({
    rows: async (scope) => {
      assert.equal(scope, tenantId);
      return [{ zammad_state: "WORKING", zammad_last_healthy_at: checkedAt }];
    },
  }, { intervalSeconds: 120, staleAfterSeconds: 360 });
  const health = () => controller.health({ principal: { tenantId } });

  t.mock.timers.tick(360_000);
  assert.deepEqual((await health()).zammad, {
    state: "WORKING",
    last_healthy_at: checkedAt,
    check_interval_seconds: 120,
    stale_after_seconds: 360,
    stale: false,
  });
  t.mock.timers.tick(1);
  assert.equal((await health()).zammad.stale, true);
});

test("the installation rejects an invalid Zammad check interval by name", () => {
  const setting = "ZAMMAD_HEALTH_CHECK_INTERVAL_SECONDS";
  const prior = process.env[setting];
  try {
    delete process.env[setting];
    assert.equal(new CaseWorkspaceHealthConfig().intervalSeconds, 300);
    for (const seconds of [60, 3600]) {
      process.env[setting] = String(seconds);
      const config = new CaseWorkspaceHealthConfig();
      assert.equal(config.intervalSeconds, seconds);
      assert.equal(config.staleAfterSeconds, seconds * 3);
    }
    for (const invalid of ["", "59", "3601", "60.5", "0x3c", "1e2"]) {
      process.env[setting] = invalid;
      assert.throws(() => new CaseWorkspaceHealthConfig(), /ZAMMAD_HEALTH_CHECK_INTERVAL_SECONDS/);
    }
  } finally {
    if (prior === undefined) delete process.env[setting];
    else process.env[setting] = prior;
  }
});

test("workspace checks refill bounded slots across slow pages in overdue order", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const release = Promise.withResolvers();
  const due = Array.from({ length: 50 }, (_, i) => ({ tenant_id: String(50 - i), instance_id: i }));
  const finished = [];
  const started = [];
  let active = 0;
  let peak = 0;
  let pages = 0;
  const worker = new CaseWorkspaceHealthWorker({
    async dueZammadHealthChecks(excluded, _seconds, limit) {
      pages++;
      return due.filter(row => !excluded?.includes(row.tenant_id)).slice(0, limit);
    },
  }, {}, { intervalSeconds: 60 });
  t.mock.method(worker, "checkInstance", async ({ instance_id: id }) => {
    started.push(id);
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    if (id % 16 === 0) await release.promise;
    finished.push(id);
    active--;
  });
  const draining = worker.drain();
  try {
    await worker.drain();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(25_000);
    assert.equal(finished.length, 46);
    assert.equal(pages, 4);
    assert.deepEqual(started, due.map(row => row.instance_id));
    assert.equal(peak, 16);
    assert.equal(active, 4);
  } finally {
    release.resolve();
    await draining;
    await worker.onModuleDestroy();
  }
});

test("a slow probe at the sweep bound leaves other slots free for the next poll", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const release = Promise.withResolvers();
  const waiting = Array.from({ length: 120 }, (_, i) => ({ tenant_id: String(i), instance_id: i }));
  const started = [];
  const worker = new CaseWorkspaceHealthWorker({
    async dueZammadHealthChecks(excluded, _seconds, limit) {
      return waiting.filter(row => !excluded.includes(row.tenant_id)).slice(0, limit);
    },
  }, {}, { intervalSeconds: 60 });
  t.mock.method(worker, "checkInstance", async (instance) => {
    started.push(instance.instance_id);
    if (instance.instance_id === 0) await release.promise;
    waiting.splice(waiting.indexOf(instance), 1);
  });
  const first = worker.drain();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started.length, 100);
    t.mock.timers.tick(5000);
    const next = worker.drain();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(started, Array.from({ length: 120 }, (_, i) => i));
    release.resolve();
    await next;
  } finally {
    release.resolve();
    await first;
    await worker.onModuleDestroy();
  }
});

test("late claim cannot use credentials after a second replica reclaims despite wall-clock skew", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const held = Promise.withResolvers();
  const requests = [];
  const tokens = [];
  const completed = [];
  const instance = { tenant_id: tenantId, instance_id: instanceId };
  const lease = {
    base_url: "https://workspace.example.test", service_secret_reference: secretReference,
    lease_expires_at: new Date(3_660_000),
  };
  t.mock.method(globalThis, "fetch", async (_target, options) => {
    requests.push(options.headers.authorization);
    return Response.json({ ...instance, package: { state: "installed" } });
  });
  function replica(name, claim) {
    return new CaseWorkspaceHealthWorker({
      async rows(_tenant, sql, args) {
        if (sql.includes("claim_zammad_health_check")) return claim;
        completed.push([name, args[2]]);
        return [{ completed: name === "current" }];
      },
    }, { async resolveApiToken() { tokens.push(name); return name; } }, { intervalSeconds: 60 });
  }
  const late = replica("expired", held.promise).checkInstance(instance);
  elapsed = 61_000;
  await replica("current", [{ ...lease, lease_expires_at: new Date(3_721_000) }]).checkInstance(instance);
  held.resolve([lease]);
  await late;
  assert.deepEqual(tokens, ["current"]);
  assert.deepEqual(requests, ["Token token=current"]);
  assert.deepEqual(completed, [["current", true]]);
});

test("timed-out workspace readiness retries with bounded backoff and settles as unhealthy", async (t) => {
  const now = new Date("2026-10-16T10:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  t.mock.method(performance, "now", () => 0);
  const timeouts = [];
  const delays = [];
  const completions = [];
  let requests = 0;
  t.mock.method(Math, "random", () => 0.5);
  t.mock.method(timers, "setTimeout", async (ms) => { delays.push(ms); });
  t.mock.method(AbortSignal, "timeout", (ms) => {
    timeouts.push(ms);
    return ms === 6000
      ? AbortSignal.abort(new DOMException("Fixture timeout", "TimeoutError"))
      : new AbortController().signal;
  });
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requests++;
    options.signal.throwIfAborted();
    assert.fail("The deadline must reach the readiness request");
  });
  t.mock.method(process.stderr, "write", () => true);

  const worker = new CaseWorkspaceHealthWorker({
    rows: async (scope, query, parameters) => {
      assert.equal(scope, tenantId);
      if (query.includes("claim_zammad_health_check")) {
        return [{
          base_url: "https://workspace.example.test",
          service_secret_reference: secretReference,
          lease_expires_at: new Date(now.getTime() + 60_000),
        }];
      }
      assert.match(query, /complete_zammad_health_check/);
      completions.push(parameters);
      return [{ completed: true }];
    },
  }, { resolveApiToken: async () => "synthetic-token" }, { intervalSeconds: 60 });
  await worker.checkInstance({ tenant_id: tenantId, instance_id: instanceId });

  assert.equal(requests, 3);
  assert.deepEqual(timeouts, [30_000, 6000, 6000, 6000]);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(completions.length, 1);
  assert.equal(completions[0][0], instanceId);
  assert.equal(completions[0][2], false);
});

async function token(scope){const now=Math.floor(Date.now()/1000);return signServiceJwt({iss:"wasalx-zammad",aud:"wasalx-control",sub:instanceId,tenant_id:tenantId,instance_id:instanceId,scope,iat:now,exp:now+120,jti:crypto.randomUUID(),zammad_user_id:"2",zammad_group_ids:["4"],zammad_group_admin:false},secret)}
function serviceAuth(){const consumed=new Set();const rows=async(id,sql,values)=>{assert.equal(id,tenantId);if(sql.includes("FROM native_membership_projections")){assert.deepEqual(values,[tenantId,instanceId,"2"]);return[]}assert.match(sql,/service_secret_reference/);return values[1]===instanceId?[{id:instanceId,tenant_id:tenantId,service_secret_reference:secretReference}]:[]};return new ServiceAuthService({rows,withTenant:async(_tenant,operation)=>operation({query:async(sql,values=[])=>({rows:sql.includes("zammad_service_assertion_jtis")?(consumed.has(values[2])?[]:(consumed.add(values[2]),[{jti:values[2]}])):await rows(tenantId,sql,values)})})},{resolveSigningSecret:async(reference,owner)=>{assert.equal(reference,secretReference);assert.deepEqual(owner,{tenantId,instanceId});return secret}})}

// These three native reply fixtures have no accepted delivery or case workflow.
function replyPrerequisite(sql,values,{ticketId,idempotencyKey,groupId,trace}){
  if(sql.includes("pg_advisory_xact_lock")&&sql.includes("FROM zammad_instances")){
    assert.deepEqual(values,[tenantId,ticketId,null]);trace.push("native-lock");return{rows:[],rowCount:1};
  }
  if(sql.includes("FROM delivery_outbox delivery LEFT JOIN delivery_media")){
    assert.deepEqual(values,[tenantId,idempotencyKey]);trace.push("accepted-delivery");return{rows:[],rowCount:0};
  }
  if(sql.includes("SELECT execution.id FROM ticket_event_executions execution")){
    assert.deepEqual(values,[tenantId,ticketId,null]);trace.push("command-clear");return{rows:[],rowCount:0};
  }
  if(sql==="SELECT pg_advisory_xact_lock(hashtextextended($1,0))"){
    assert.deepEqual(values,[`ticket-outbound:${tenantId}:${ticketId}`]);trace.push("reply-lock");return{rows:[],rowCount:1};
  }
  if(sql.startsWith("SELECT reply_to_message_id FROM delivery_outbox")){
    assert.deepEqual(values,[tenantId,idempotencyKey]);trace.push("accepted-quote");return{rows:[],rowCount:0};
  }
  if(sql.includes("SELECT link.external_message_id")){
    assert.deepEqual(values,[tenantId,"12000000-0000-4000-8000-000000000001",ticketId,groupId,null,null,false]);trace.push("quote-target");return{rows:[],rowCount:0};
  }
  return null;
}

test("production Zammad API authenticates the registered instance, inserts an outbox row, and wakes its tenant",async()=>{
  const calls=[];
  const prerequisiteTrace=[];
  const client={query:async(sql,values=[])=>{
    const prerequisite=replyPrerequisite(sql,values,{ticketId:"42",idempotencyKey:"zammad:42:9",groupId:"fixture-0009@example.test",trace:prerequisiteTrace});if(prerequisite)return prerequisite;
    if(sql.includes("FROM case_correlations correlation")){assert.deepEqual(values,[tenantId,"13000000-0000-4000-8000-000000000001","42","12000000-0000-4000-8000-000000000001","fixture-0009@example.test"]);prerequisiteTrace.push("active-case");return{rows:[],rowCount:0};}
    if(sql.startsWith("SELECT id FROM case_correlations")){assert.deepEqual(values,[tenantId,"13000000-0000-4000-8000-000000000001","42"]);prerequisiteTrace.push("historical-case");return{rows:[],rowCount:0};}
    if(sql.includes("SELECT c.id AS connection_id"))return{rows:[{connection_id:"12000000-0000-4000-8000-000000000001",binding_id:"13000000-0000-4000-8000-000000000001",group_workspace_group_id:null,bot_conversation_id:null,external_chat_id:null,provider:"WAHA",agent_prefix:"Agent:",agent_identity_placement:"HEADER",media_enabled:true}]};
    if(sql.includes("INSERT INTO delivery_outbox")){calls.push("insert");return{rows:[{id:"delivery-1",state:"QUEUED"}]}}
    throw new Error(`Unexpected SQL ${sql}`);
  }};
  const database={rows:async(_tenant,sql)=>{if(sql.includes("FROM zammad_instances"))return[{id:"11000000-0000-4000-8000-000000000001"}];throw new Error(`Unexpected SQL ${sql}`)},withTenant:async(_tenant,operation)=>operation(client)};
  const drain={wake:async tenant=>calls.push(`wake:${tenant}`)};
  const controller=new ZammadInternalController(database,serviceAuth(),drain);
  const result=await controller.outbound(`Bearer ${await token("zammad:outbound")}`,{tenant_id:"10000000-0000-4000-8000-000000000001",connection_id:"12000000-0000-4000-8000-000000000001",group_id:"fixture-0009@example.test",ticket_id:42,article_id:9,body:"Resolved",content_type:"text/plain",idempotency_key:"zammad:42:9",internal:false,agent:{id:2,display_name:"Support"}});
  assert.deepEqual(result,{id:"delivery-1",state:"QUEUED"});
  assert.deepEqual(calls,["insert","wake:10000000-0000-4000-8000-000000000001"]);
  assert.deepEqual(prerequisiteTrace,["native-lock","accepted-delivery","native-lock","command-clear","reply-lock","accepted-quote","quote-target","active-case","historical-case"]);
});

test("Zammad agents reply to a human-owned private WhatsApp conversation",async()=>{
  const conversationId="44000000-0000-4000-8000-000000000001";
  const chatId="12025550116@c.us";
  const calls=[];
  const prerequisiteTrace=[];
  const client={query:async(sql,values=[])=>{
    const prerequisite=replyPrerequisite(sql,values,{ticketId:"77",idempotencyKey:"zammad:77:10",groupId:"12025550116@c.us",trace:prerequisiteTrace});if(prerequisite)return prerequisite;
    if(sql.includes("JOIN whatsapp_groups"))return{rows:[]};
    if(sql.includes("FROM bot_conversations conversation"))return{rows:[{connection_id:"12000000-0000-4000-8000-000000000001",binding_id:null,group_workspace_group_id:null,bot_conversation_id:conversationId,external_chat_id:chatId,provider:"WAHA",agent_prefix:"Agent:",agent_identity_placement:"HEADER",media_enabled:true}]};
    if(sql.includes("INSERT INTO delivery_outbox")){
      assert.equal(values[2],null);
      assert.equal(values[3],null);
      assert.equal(values[4],conversationId);
      assert.equal(values[5],chatId);
      calls.push("insert");
      return{rows:[{id:"delivery-direct",state:"QUEUED"}]};
    }
    throw new Error(`Unexpected SQL ${sql}`);
  }};
  const database={rows:async(_tenant,sql)=>sql.includes("FROM zammad_instances")?[{id:instanceId}]:[],withTenant:async(_tenant,operation)=>operation(client)};
  const controller=new ZammadInternalController(database,serviceAuth(),{wake:async tenant=>calls.push(`wake:${tenant}`)});
  const result=await controller.outbound(`Bearer ${await token("zammad:outbound")}`,{tenant_id:tenantId,connection_id:"12000000-0000-4000-8000-000000000001",group_id:chatId,ticket_id:77,article_id:10,body:"A human reply",content_type:"text/plain",idempotency_key:"zammad:77:10",internal:false,agent:{id:2,display_name:"Support"}});
  assert.deepEqual(result,{id:"delivery-direct",state:"QUEUED"});
  assert.deepEqual(calls,["insert",`wake:${tenantId}`]);
  assert.deepEqual(prerequisiteTrace,["native-lock","accepted-delivery","native-lock","command-clear"]);
});

test("Zammad ticket replies can use an authorized captured group without an automation binding",async()=>{
  const groupId="13000000-0000-4000-8000-000000000001";const calls=[];let workspaceSql;
  const prerequisiteTrace=[];
  const client={query:async(sql,values=[])=>{
    const prerequisite=replyPrerequisite(sql,values,{ticketId:"42",idempotencyKey:"zammad:42:9",groupId:"fixture-0020@example.test",trace:prerequisiteTrace});if(prerequisite)return prerequisite;
    if(sql.includes("JOIN group_bindings"))return{rows:[]};
    if(sql.includes("JOIN group_workspace_settings workspace")){workspaceSql=sql;return{rows:[{connection_id:"12000000-0000-4000-8000-000000000001",binding_id:null,group_workspace_group_id:groupId,bot_conversation_id:null,external_chat_id:null,provider:"WAHA",agent_prefix:"Agent:",agent_identity_placement:"HEADER",media_enabled:true}]};}
    if(sql.includes("INSERT INTO delivery_outbox")){assert.equal(values[2],null);assert.equal(values[3],groupId);assert.equal(values[6],"42");assert.equal(values[7],"9");calls.push("insert");return{rows:[{id:"delivery-workspace",state:"QUEUED"}]};}
    throw new Error(`Unexpected SQL ${sql}`);
  }};
  const database={rows:async(_tenant,sql)=>sql.includes("FROM zammad_instances")?[{id:instanceId}]:[],withTenant:async(_tenant,operation)=>operation(client)};
  const controller=new ZammadInternalController(database,serviceAuth(),{wake:async tenant=>calls.push(`wake:${tenant}`)});
  const result=await controller.outbound(`Bearer ${await token("zammad:outbound")}`,{tenant_id:tenantId,connection_id:"12000000-0000-4000-8000-000000000001",group_id:"fixture-0020@example.test",ticket_id:42,article_id:9,body:"Update",content_type:"text/plain",idempotency_key:"zammad:42:9",internal:false,agent:{id:2,display_name:"Support"}});
  assert.deepEqual(result,{id:"delivery-workspace",state:"QUEUED"});assert.deepEqual(calls,["insert",`wake:${tenantId}`]);
  assert.match(workspaceSql,/FOR SHARE OF c,g,workspace/);assert.doesNotMatch(workspaceSql,/FOR SHARE OF [^`]*tenant/);
  assert.deepEqual(prerequisiteTrace,["native-lock","accepted-delivery","native-lock","command-clear","reply-lock","accepted-quote","quote-target"]);
});

test("Zammad ticket template send refuses a missing Meta messaging account without queueing",async()=>{
  const connectionId="12000000-0000-4000-8000-000000000001";
  const accountId="12345",templateId="341",digest="a".repeat(64);
  const effects=[];
  const client={query:async(sql,values)=>{
    if(sql.includes("pg_advisory_xact_lock")&&sql.includes("FROM zammad_instances"))return {rows:[],rowCount:1};
    if(sql.includes("session.opaque_session_id AS phone_id"))return {rows:[{id:"conversation",human_ownership_epoch:"1",account_id:accountId}]};
    if(sql.includes("FROM delivery_outbox delivery LEFT JOIN delivery_media")||
      sql.includes("FROM ticket_event_executions execution")||sql.includes("FROM direct_native_reply_intents"))return {rows:[]};
    if(sql.includes("app.meta_customer_window_open"))return {rows:[{open:false}]};
    if(sql.includes("app.lock_meta_ticket_template_account_status")){
      assert.deepEqual(values,[connectionId,accountId]);
      return {rows:[]};
    }
    if(sql.includes("INSERT INTO delivery_outbox")){effects.push("queue");return {rows:[{id:"delivery",state:"QUEUED"}]};}
    if(sql.includes("INSERT INTO audit_events")){effects.push("audit");return {rows:[]};}
    assert.fail(`Unexpected SQL: ${sql}`);
  }};
  const controller=new ZammadInternalController({rows:async()=>[{id:instanceId}],withTenant:async(_scope,work)=>work(client)},
    serviceAuth(),{wake:async()=>effects.push("wake")});
  controller.approvedTemplates=async()=>[{id:templateId,semanticSha256:digest,parameterCount:1,name:"order_update",language:"en"}];
  await assert.rejects(controller.sendTicketTemplate(`Bearer ${await token("zammad:outbound")}`,{
    tenant_id:tenantId,connection_id:connectionId,group_id:"15558880100",ticket_id:42,
    request_token:crypto.randomUUID(),template_id:templateId,template_sha256:digest,parameters:["42"],
  }),error=>error.getStatus?.()===409&&error.getResponse().code==="META_TICKET_TEMPLATE_PAYMENT_RESPONSIBILITY_REQUIRED");
  assert.deepEqual(effects,[]);
});

test("production Zammad API refuses internal notes before queueing",async()=>{const database={rows:async()=>[{id:instanceId}]};const controller=new ZammadInternalController(database,serviceAuth(),{wake:async()=>{throw new Error("must not wake")}});const authorization=`Bearer ${await token("zammad:outbound")}`;await assert.rejects(()=>controller.outbound(authorization,{tenant_id:tenantId,connection_id:"c",group_id:"g",ticket_id:42,article_id:9,body:"Private",idempotency_key:"zammad:42:9",internal:true}),BadRequestException)});

test("WAHA ingress verifies the official SHA-512 raw-body signature and durably wakes one tenant",async()=>{const body={id:"evt_1",timestamp:Date.now(),event:"message",session:"session-1",engine:"GOWS",metadata:{connectionId:"12000000-0000-4000-8000-000000000001"},payload:{id:"m1",from:"fixture-0019@example.test",body:"1234567890"}};const raw=JSON.stringify(body);const hmacSecret="webhook-test-secret-at-least-16";const timestamp=String(body.timestamp);const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-512"},false,["sign"]);const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");const route={tenant_id:"10000000-0000-4000-8000-000000000001",connection_id:"12000000-0000-4000-8000-000000000001",provider:"WAHA",hmac_secret_reference:"secret://webhook"};const calls=[];const database={resolveWahaWebhookRoute:async()=>route,acceptWebhookEvent:async()=>{calls.push("accepted");return{id:"event-row",duplicate:false}}};const controller=new WebhookIngressController(database,{resolveHmac:async()=>hmacSecret},{wakeInbound:async tenant=>calls.push(`wake:${tenant}`)});const result=await controller.waha("a".repeat(48),{rawBody:new TextEncoder().encode(raw),headers:{"x-webhook-hmac":signature,"x-webhook-hmac-algorithm":"sha512","x-webhook-timestamp":timestamp,"x-webhook-request-id":"request-1"}},body);assert.deepEqual(result,{accepted:true,duplicate:false,event_id:"event-row"});assert.deepEqual(calls,["accepted","wake:10000000-0000-4000-8000-000000000001"])});

test("pinned WAHA GOWS webhook omission falls back only to database-verified GOWS",async()=>{
  const body={id:"evt_gows_omission",timestamp:Date.now(),event:"message",session:"session-1",metadata:{connectionId:"12000000-0000-4000-8000-000000000001"},payload:{id:"m1"}};
  const raw=JSON.stringify(body);const secret="webhook-test-secret-at-least-16";const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(secret),{name:"HMAC",hash:"SHA-512"},false,["sign"]);const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");
  let acceptedInput;const route={tenant_id:tenantId,connection_id:body.metadata.connectionId,provider:"WAHA",hmac_secret_reference:"secret://webhook"};
  const controller=new WebhookIngressController({resolveWahaWebhookRoute:async()=>route,acceptWebhookEvent:async(_route,input)=>{acceptedInput=input;return{id:"event-row",duplicate:false}}},{resolveHmac:async()=>secret},{wakeInbound:async()=>{}});
  await controller.waha("a".repeat(48),{rawBody:new TextEncoder().encode(raw),headers:{"x-webhook-hmac":signature,"x-webhook-hmac-algorithm":"sha512","x-webhook-timestamp":String(body.timestamp)}},body);
  assert.equal(acceptedInput.providerEngine,"GOWS");
});

test("signed WAHA ingress rejects missing or mismatched session ownership without persistence or wake",async()=>{
  const hmacSecret="webhook-test-secret-at-least-16";
  const route={tenant_id:tenantId,connection_id:"12000000-0000-4000-8000-000000000001",provider:"WAHA",hmac_secret_reference:"secret://webhook"};
  let persisted=0;let wakes=0;
  const database={
    resolveWahaWebhookRoute:async()=>route,
    acceptWebhookEvent:async(_route,input)=>{
      if(input.providerSessionKey!=="session-1"||input.providerEngine!=="GOWS")throw new BadRequestException("Webhook event ownership is invalid");
      persisted+=1;return{id:"event-row",duplicate:false};
    },
  };
  const controller=new WebhookIngressController(database,{resolveHmac:async()=>hmacSecret},{wakeInbound:async()=>{wakes+=1}});
  const valid={id:"evt_owner",timestamp:Date.now(),event:"message",session:"session-1",engine:"GOWS",metadata:{connectionId:route.connection_id},payload:{id:"m1"}};
  for(const body of [
    {...valid,session:undefined},
    {...valid,session:"wrong-session"},
    {...valid,engine:null},
    {...valid,engine:{}},
    {...valid,engine:""},
    {...valid,engine:"NOWEB"},
    {...valid,metadata:undefined},
    {...valid,metadata:{connectionId:"12000000-0000-4000-8000-000000000099"}},
    {...valid,event:"presence.update"},
  ]){
    const raw=JSON.stringify(body);
    const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-512"},false,["sign"]);
    const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");
    await assert.rejects(()=>controller.waha("a".repeat(48),{rawBody:new TextEncoder().encode(raw),headers:{
      "x-webhook-hmac":signature,"x-webhook-hmac-algorithm":"sha512","x-webhook-timestamp":String(body.timestamp),
    }},body),BadRequestException);
  }
  assert.equal(persisted,0);assert.equal(wakes,0);
});

test("WAHA ingress deduplicates the signed event when unsigned transport headers change",async()=>{
  const body={id:"evt_replay",timestamp:Date.now(),event:"message",session:"session-1",engine:"GOWS",metadata:{connectionId:"12000000-0000-4000-8000-000000000001"},payload:{id:"message-replay"}};
  const raw=JSON.stringify(body);
  const hmacSecret="webhook-test-secret-at-least-16";
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-512"},false,["sign"]);
  const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");
  const route={tenant_id:tenantId,connection_id:"12000000-0000-4000-8000-000000000001",provider:"WAHA",hmac_secret_reference:"secret://webhook"};
  const eventIds=[];
  const wakes=[];
  const database={resolveWahaWebhookRoute:async()=>route,acceptWebhookEvent:async(_route,input)=>{eventIds.push(input.providerEventId);return{id:"event-row",duplicate:eventIds.length>1}}};
  const controller=new WebhookIngressController(database,{resolveHmac:async()=>hmacSecret},{wakeInbound:async tenant=>wakes.push(tenant)});
  const request=(requestId,timestamp)=>({rawBody:new TextEncoder().encode(raw),headers:{"x-webhook-hmac":signature,"x-webhook-hmac-algorithm":"sha512","x-webhook-timestamp":timestamp,"x-webhook-request-id":requestId}});
  assert.equal((await controller.waha("a".repeat(48),request("transport-one",String(body.timestamp)),body)).duplicate,false);
  assert.equal((await controller.waha("a".repeat(48),request("transport-two",String(body.timestamp)),body)).duplicate,true);
  assert.deepEqual(eventIds,["evt_replay","evt_replay"]);
  assert.deepEqual(wakes,[tenantId]);
});

test("webhook HMAC rejects stale millisecond timestamps and wrong algorithms",async()=>{const result=await verifyProviderHmac({rawBody:"{}",secret:"test-secret",provided:"0".repeat(128),algorithm:"sha512",timestamp:"1",now:1_000_000,requireTimestamp:true,maxAgeSeconds:1});assert.deepEqual(result,{valid:false,reason:"stale"});const controller=new WebhookIngressController({resolveWahaWebhookRoute:async()=>({tenant_id:"t",connection_id:"c",provider:"WAHA",hmac_secret_reference:"secret://x"})},{resolveHmac:async()=>"webhook-test-secret-at-least-16"},{wakeInbound:async()=>{}});await assert.rejects(()=>controller.waha("a".repeat(48),{rawBody:new TextEncoder().encode("{}"),headers:{"x-webhook-hmac-algorithm":"sha256"}},{}),UnauthorizedException)});

test("WAHA ingress binds freshness to the signed body timestamp before persistence or wake",async()=>{
  const hmacSecret="webhook-test-secret-at-least-16";
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-512"},false,["sign"]);
  const route={tenant_id:tenantId,connection_id:"12000000-0000-4000-8000-000000000001",provider:"WAHA",hmac_secret_reference:"secret://webhook"};
  let persisted=0;let wakes=0;
  const database={resolveWahaWebhookRoute:async()=>route,acceptWebhookEvent:async()=>{persisted++;return{id:"event-row",duplicate:false}}};
  const controller=new WebhookIngressController(database,{resolveHmac:async()=>hmacSecret},{wakeInbound:async()=>{wakes++}});
  const attempt=async(bodyTimestamp,headerTimestamp)=>{
    const body={id:"evt_freshness",timestamp:bodyTimestamp,event:"message",payload:{id:"message-freshness"}};
    const raw=JSON.stringify(body);
    const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");
    const request={rawBody:new TextEncoder().encode(raw),headers:{"x-webhook-hmac":signature,"x-webhook-hmac-algorithm":"sha512",...(headerTimestamp===undefined?{}:{"x-webhook-timestamp":headerTimestamp})}};
    await assert.rejects(()=>controller.waha("a".repeat(48),request,body),UnauthorizedException);
  };
  const now=Date.now();
  for(const [bodyTimestamp,headerTimestamp] of [
    [now,undefined],
    [now-301_000,String(now-301_000)],
    [now+301_000,String(now+301_000)],
    [now-301_000,String(now)],
  ]){
    await attempt(bodyTimestamp,headerTimestamp);
  }
  assert.equal(persisted,0);
  assert.equal(wakes,0);
});

test("webhook secret resolution is bounded, redirect-safe, and exposes retryability without leaking values",async()=>{
  const saved={url:process.env.SECRET_SIDECAR_URL,token:process.env.SECRET_SIDECAR_TOKEN,node:process.env.NODE_ENV};const previousFetch=globalThis.fetch;
  process.env.NODE_ENV="test";process.env.SECRET_SIDECAR_URL="http://secrets.internal";process.env.SECRET_SIDECAR_TOKEN="read-only-sidecar-token";
  const resolver=new WebhookSecretService();let request;const reference=`secret://tenants/${tenantId}/routing/test`;const owner={kind:"routing",tenantId};
  try{
    globalThis.fetch=async(_input,init)=>{request=init;return new Response(JSON.stringify({accessToken:"notion-access-token-value",refreshToken:"notion-refresh-token-value",hmacKey:"routing-hmac-secret-value"}),{headers:{"content-type":"application/json"}})};
    assert.equal(await resolver.resolveHmac(reference,owner),"routing-hmac-secret-value");assert.equal(request.redirect,"error");
    let fetched=false;globalThis.fetch=async()=>{fetched=true;return new Response()};await assert.rejects(()=>resolver.resolveHmac(reference,{kind:"routing",tenantId:"20000000-0000-4000-8000-000000000002"}),error=>error instanceof WebhookSecretResolutionError&&!error.retryable);assert.equal(fetched,false);
    for(const status of [408,425,429,500]){globalThis.fetch=async()=>new Response(null,{status});await assert.rejects(()=>resolver.resolveHmac(reference,owner),error=>error instanceof WebhookSecretResolutionError&&error.retryable)}
    globalThis.fetch=async()=>new Response(null,{status:400});await assert.rejects(()=>resolver.resolveHmac(reference,owner),error=>error instanceof WebhookSecretResolutionError&&!error.retryable);
    for(const body of [JSON.stringify(["not-a-record"]),JSON.stringify({hmacKey:{nested:"invalid"}}),JSON.stringify({hmacKey:"a".repeat(16),value:"b".repeat(16)}),"x".repeat(16_385)]){
      globalThis.fetch=async()=>new Response(body,{headers:{"content-type":"application/json"}});await assert.rejects(()=>resolver.resolveHmac(reference,owner),error=>error instanceof WebhookSecretResolutionError&&!error.retryable);
    }
  }finally{
    resolver.onModuleDestroy();globalThis.fetch=previousFetch;
    if(saved.url===undefined)delete process.env.SECRET_SIDECAR_URL;else process.env.SECRET_SIDECAR_URL=saved.url;
    if(saved.token===undefined)delete process.env.SECRET_SIDECAR_TOKEN;else process.env.SECRET_SIDECAR_TOKEN=saved.token;
    if(saved.node===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=saved.node;
  }
});

test("routing webhook verifies signed raw JSON and only wakes a replay-fenced full pull",async()=>{const hmacSecret="routing-webhook-test-secret";const body={id:"evt-routing-1",timestamp:new Date().toISOString()};const raw=JSON.stringify(body);const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");const calls=[];const route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"notion",kind:"NOTION",secret_reference:`secret://tenants/${tenantId}/routing/notion`};const controller=new WebhookIngressController({resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async()=>{calls.push("enqueue");return{job_id:"job-1",duplicate:false}}},{resolveHmac:async()=>hmacSecret},{wakeRouting:async tenant=>calls.push(`wake:${tenant}`)},{externalConnectorsEnabled:async()=>true});const result=await controller.routing("a".repeat(43),{rawBody:new TextEncoder().encode(raw),headers:{"content-type":"application/json","x-notion-signature":`sha256=${signature}`}},body);assert.deepEqual(result,{accepted:true,duplicate:false,event_id:"job-1"});assert.deepEqual(calls,["enqueue",`wake:${tenantId}`])});

test("Notion webhook verification stores the provider token beside the existing OAuth credential",async()=>{
  const route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"notion",kind:"NOTION",secret_reference:`secret://tenants/${tenantId}/routing/notion`};
  const stored=[];const generatedKey="g".repeat(43);
  const controller=new WebhookIngressController(
    {resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async()=>assert.fail("verification must not enqueue")},
    {resolveHmac:async()=>generatedKey,resolveRoutingCredential:async()=>({hmacKey:generatedKey,accessToken:"oauth-access",refreshToken:"oauth-refresh"})},
    {wakeRouting:async()=>assert.fail("verification must not wake")},
    {externalConnectorsEnabled:async()=>true},
    {storeRoutingCredential:async(reference,value)=>stored.push([reference,value])},
  );
  const body={verification_token:"notion-verification-token"};
  assert.deepEqual(await controller.routing("a".repeat(43),{rawBody:new TextEncoder().encode(JSON.stringify(body)),headers:{"content-type":"application/json"}},body),{accepted:true,verification:true});
  assert.deepEqual(stored,[[route.secret_reference,{hmacKey:"notion-verification-token",accessToken:"oauth-access",refreshToken:"oauth-refresh"}]]);
});

test("an unsigned Notion verification cannot replace a key that Notion already set",async()=>{
  const route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"notion",kind:"NOTION",secret_reference:`secret://tenants/${tenantId}/routing/notion`};
  const current="secret_"+"n".repeat(43);
  const controller=new WebhookIngressController(
    {resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async()=>assert.fail("verification must not enqueue")},
    {resolveHmac:async()=>current,resolveRoutingCredential:async()=>({hmacKey:current,accessToken:"oauth-access"})},
    {wakeRouting:async()=>assert.fail("verification must not wake")},
    {externalConnectorsEnabled:async()=>true},
    {storeRoutingCredential:async()=>assert.fail("the verified key must not change")},
  );
  const send=verification_token=>{const body={verification_token};return controller.routing("a".repeat(43),{rawBody:new TextEncoder().encode(JSON.stringify(body)),headers:{"content-type":"application/json"}},body)};
  await assert.rejects(()=>send("attacker-chosen-signing-key"),UnauthorizedException);
  assert.deepEqual(await send(current),{accepted:true,verification:true});
});

test("custom routing ingress deduplicates the signed body when unsigned headers change",async()=>{
  const body={changed:["customer-routing"]};
  const raw=JSON.stringify(body);
  const hmacSecret="routing-webhook-test-secret";
  const key=await crypto.subtle.importKey("raw",new TextEncoder().encode(hmacSecret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const signature=Array.from(new Uint8Array(await crypto.subtle.sign("HMAC",key,new TextEncoder().encode(raw))),byte=>byte.toString(16).padStart(2,"0")).join("");
  const route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"custom",kind:"CUSTOM",secret_reference:`secret://tenants/${tenantId}/routing/custom`};
  const dedupeKeys=[];
  const wakes=[];
  const controller=new WebhookIngressController({resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async(_route,keyValue)=>{dedupeKeys.push(keyValue);return{job_id:"job-1",duplicate:dedupeKeys.length>1}}},{resolveHmac:async()=>hmacSecret},{wakeRouting:async tenant=>wakes.push(tenant)},{externalConnectorsEnabled:async()=>true});
  const request=(eventId,timestamp)=>({rawBody:new TextEncoder().encode(raw),headers:{"content-type":"application/json","x-wasalx-signature":`sha256=${signature}`,"x-wasalx-event-id":eventId,"x-wasalx-timestamp":timestamp}});
  assert.equal((await controller.routing("a".repeat(43),request("transport-one","1"),body)).duplicate,false);
  assert.equal((await controller.routing("a".repeat(43),request("transport-two",String(Date.now())),body)).duplicate,true);
  assert.equal(dedupeKeys[0],dedupeKeys[1]);
  assert.deepEqual(wakes,[tenantId]);
});

test("routing webhook rejects stale Zoho callbacks before enqueueing",async()=>{const route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"zoho",kind:"ZOHO",secret_reference:`secret://tenants/${tenantId}/routing/zoho`};const controller=new WebhookIngressController({resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async()=>assert.fail("must not enqueue")},{resolveHmac:async()=>"zoho-verification-token"},{wakeRouting:async()=>assert.fail("must not wake")},{externalConnectorsEnabled:async()=>true});const body={server_time:1,token:"zoho-verification-token"};await assert.rejects(()=>controller.routing("a".repeat(43),{rawBody:new TextEncoder().encode(JSON.stringify(body)),headers:{"content-type":"application/json"}},body),UnauthorizedException)});

test("routing webhook is hidden before its secret is read when external connectors are disabled",async()=>{
  const asked=[],route={tenant_id:tenantId,source_state_id:"53000000-0000-4000-8000-000000000001",source_id:"crm",kind:"HTTP_JSON",secret_reference:`secret://tenants/${tenantId}/routing/crm`};
  for(const connectors of [undefined,{externalConnectorsEnabled:async tenant=>{asked.push(tenant);return false}}]){
    const controller=new WebhookIngressController({resolveClientRoutingWebhookRoute:async()=>route,enqueueClientRoutingWebhook:async()=>assert.fail("must not enqueue")},{resolveHmac:async()=>assert.fail("secrets must not be resolved")},{wakeRouting:async()=>assert.fail("must not wake")},connectors);
    await assert.rejects(()=>controller.routing("a".repeat(43),{headers:{"content-type":"application/json"},rawBody:Buffer.from("{}")},{}),NotFoundException);
  }
  assert.deepEqual(asked,[tenantId]);
});
