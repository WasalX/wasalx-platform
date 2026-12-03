import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { BotFlowsService } from "../services/control-api/dist/bot-flows.service.js";
import { DeliveriesController } from "../services/control-api/dist/deliveries.controller.js";
import { GroupsController } from "../services/control-api/dist/groups.controller.js";
import { GroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";
import { RuleGovernanceService } from "../services/control-api/dist/rule-governance.service.js";
import { PlatformOperationsService } from "../services/control-api/dist/platform-operations.service.js";
import { SupportAccessService } from "../services/control-api/dist/support-access.service.js";
import { TenantProvisioningService } from "../services/control-api/dist/tenant-provisioning.service.js";

const id = "30000000-0000-4000-8000-0000000000ab";
const activeId = "30000000-0000-4000-8000-0000000000cd";
const otherId = "30000000-0000-4000-8000-0000000000ef";
const principal = {
  tenantId: "10000000-0000-4000-8000-000000000001",
  userId: "20000000-0000-4000-8000-000000000001",
  role: "tenant_owner",
};
const request = { id: "uuid-replay-fixture", principal };
const key = "uuid-replay-fixture";
const result = { id: otherId, revision: 2 };

const hash = (json) => createHash("sha256").update(json).digest("hex");
function sortedJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return (
    "{" +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + sortedJson(value[key]))
      .join(",") +
    "}"
  );
}

function replayDatabase(action, input, serialize) {
  return {
    withTenant: async (tenantId, run) => {
      assert.equal(tenantId, principal.tenantId);
      return run({
        query: async (sql, values) => {
          if (sql.includes("pg_advisory_xact_lock")) return { rows: [] };
          assert.match(
            sql,
            /FROM (bot_flow_operations|rule_set_operations)\b/u,
            "replay must not mutate",
          );
          assert.deepEqual(values, [tenantId, key]);
          return {
            rows: [{ action, request_sha256: hash(serialize(input)), result }],
          };
        },
      });
    },
  };
}

const wake = { wake: async () => {}, wakeRouting: async () => {} };
const catalog = {
  get: async () => ({
    groups: [{ id: "2", active: true, serviceIdentityCanCreate: true }],
    owners: [],
    slas: [],
    calendars: [],
  }),
};
function bot(database) {
  return new BotFlowsService(database, wake, catalog, undefined, {
    externalConnectorsEnabled: true,
  });
}
const flow = {
  schemaVersion: 1,
  name: "Support",
  start: "hello",
  maxSteps: 5,
  nodes: [{ id: "hello", type: "end" }],
};
const routing = {
  schemaVersion: 1,
  name: "Client routing",
  supportGroupIds: ["2"],
  fallback: { zammadGroupId: "2" },
  sources: [
    {
      id: "manual",
      name: "Manual",
      kind: "MANUAL",
      syncMode: "MANUAL",
      fieldMapping: {},
    },
  ],
  clients: [
    {
      id: "acme",
      name: "Acme",
      routeSourceId: "manual",
      zammadGroupId: "2",
      matchers: [{ kind: "DOMAIN", sourceId: "manual", value: "acme.example" }],
    },
  ],
};

const ruleBody = (active) => ({
  expectedActiveRuleSetId: active,
  expectedActiveRevision: 1,
});
const expectedActive = (ruleSetId) => ({ ruleSetId, revision: 1 });
const qualification = (integrationId) => ({
  integrationId,
  expectedIntegrationRevision: 1,
  expectedRoutingRevision: 1,
});
const assignment = (connectionId, familyId) => ({
  connectionId,
  familyId,
  zammadGroupId: "2",
});
const pause = { state: "PAUSED", expectedRevision: 1 };
const attribution = {
  agentPrefix: "Agent:",
  agentIdentityPlacement: "FOOTER",
  expectedRevision: 1,
};
const command = { action: "CLOSE", expectedFencingToken: 1 };
const botActivation = (active) => ({
  expectedRevision: 1,
  expectedActiveFlowVersionId: active,
});
const routingActivation = (active) => ({
  expectedRevision: 1,
  expectedActiveRoutingVersionId: active,
});
const binding = (groupId, flowVersionId) => ({
  event: "reference_received",
  groupId,
  mode: "CUSTOM",
  flowVersionId,
  expectedRevision: 1,
});
const groupCapture = {
  captureEnabled: false,
  retentionDays: 30,
  visibility: "RESTRICTED",
  agentPrefix: "Agent:",
  agentIdentityPlacement: "HEADER",
  expectedVersion: 1,
};
const groupGrant = { subjectType: "USER", subjectExternalId: "17" };
const groupToggle = { enabled: false, expectedRevision: 1 };
const stop = {
  expectedRevision: "2026-01-01 00:00:00+00",
  confirmation: "STOP",
};
const groupBinding = (ruleSetId) => ({
  ruleSetId,
  zammadGroupId: "2",
  acknowledgementTemplate: "Received",
  agentPrefix: "Agent:",
  expectedRevision: 0,
});

const cases = [
  [
    "rule clone",
    "CLONE",
    (sourceId) => ({ action: "CLONE", sourceId, override: { rules: null } }),
    (db, a) =>
      new RuleGovernanceService(db).clone(principal, a, key, request.id, {}),
    sortedJson,
  ],
  [
    "rule activate",
    "ACTIVATE",
    (targetId, active) => ({
      action: "ACTIVATE",
      targetId,
      input: { expectedRevision: 1, expectedActive: expectedActive(active) },
    }),
    (db, a, b) =>
      new RuleGovernanceService(db).activate(principal, a, key, request.id, {
        expectedRevision: 1,
        ...ruleBody(b),
      }),
    sortedJson,
  ],
  [
    "rule rollback",
    "ROLLBACK",
    (sourceId, active) => ({
      action: "ROLLBACK",
      sourceId,
      input: {
        expectedSourceRevision: 1,
        expectedActive: expectedActive(active),
      },
    }),
    (db, a, b) =>
      new RuleGovernanceService(db).rollback(principal, a, key, request.id, {
        expectedSourceRevision: 1,
        ...ruleBody(b),
      }),
    sortedJson,
  ],
  [
    "bot clone",
    "CLONE",
    (flowVersionId) => ({ action: "CLONE", flowVersionId, definition: flow }),
    (db, a) => bot(db).clone(principal, a, key, request.id, flow),
  ],
  [
    "bot activate",
    "ACTIVATE",
    (flowVersionId, active) => ({
      action: "ACTIVATE",
      flowVersionId,
      input: botActivation(active),
    }),
    (db, a, b) =>
      bot(db).activate(principal, a, key, request.id, botActivation(b)),
  ],
  [
    "bot assign",
    "ASSIGN",
    (a, b) => ({
      action: "ASSIGN",
      attributionPolicy: "PRESERVE_OMITTED",
      input: assignment(a, b),
    }),
    (db, a, b) => bot(db).assign(principal, key, request.id, assignment(a, b)),
  ],
  [
    "bot assignment state",
    "ASSIGNMENT_STATE",
    (assignmentId) => ({ assignmentId, ...pause }),
    (db, a) => bot(db).setAssignmentState(principal, a, key, request.id, pause),
  ],
  [
    "bot assignment attribution",
    "ASSIGNMENT_ATTRIBUTION",
    (assignmentId) => ({ assignmentId, ...attribution }),
    (db, a) =>
      bot(db).setAssignmentAttribution(
        principal,
        a,
        key,
        request.id,
        attribution,
      ),
  ],
  [
    "bot conversation command",
    "CONVERSATION_COMMAND",
    (conversationId) => ({
      action: "CONVERSATION_COMMAND",
      conversationId,
      input: command,
    }),
    (db, a) =>
      bot(db).commandConversation(principal, a, key, request.id, command),
  ],
  [
    "ticket event binding",
    "TICKET_EVENT_BIND",
    binding,
    (db, a, b) =>
      bot(db).bindTicketEvent(principal, key, request.id, binding(a, b)),
  ],
  [
    "client routing qualify",
    "ROUTING_SYNC",
    (versionId, integrationId) => ({
      action: "ROUTING_QUALIFY",
      versionId,
      sourceId: "manual",
      input: qualification(integrationId),
    }),
    (db, a, b) =>
      bot(db).qualifyRoutingSource(
        principal,
        a,
        "manual",
        key,
        request.id,
        qualification(b),
      ),
  ],
  [
    "client routing activate",
    "ROUTING_ACTIVATE",
    (versionId, active) => ({
      action: "ROUTING_ACTIVATE",
      versionId,
      input: routingActivation(active),
    }),
    (db, a, b) =>
      bot({
        ...db,
        rows: async () => [{ definition: routing }],
      }).activateRouting(principal, a, key, request.id, routingActivation(b)),
  ],
  [
    "group workspace capture",
    "GROUP_WORKSPACE_CAPTURE",
    (groupId) => ({ groupId, ...groupCapture }),
    (db, a) =>
      new GroupWorkspaceController(db).updateGroup(
        request,
        a,
        key,
        groupCapture,
      ),
  ],
  [
    "group workspace grant",
    "GROUP_WORKSPACE_GRANT",
    (groupId) => ({ groupId, ...groupGrant }),
    (db, a) =>
      new GroupWorkspaceController(db).grant(request, a, key, groupGrant),
  ],
  [
    "group workspace revoke",
    "GROUP_WORKSPACE_REVOKE",
    (groupId, grantId) => ({ groupId, grantId }),
    (db, a, b) => new GroupWorkspaceController(db).revoke(request, a, b, key),
  ],
  [
    "group binding state",
    "GROUP_BINDING_TOGGLE",
    (groupId) => ({ groupId, ...groupToggle }),
    (db, a) => new GroupsController(db).toggle(request, a, key, groupToggle),
  ],
  [
    "group binding save",
    "GROUP_BINDING_SAVE",
    (groupId, ruleSetId) => ({
      groupId,
      displayName: null,
      ruleSetId,
      zammadGroupId: "2",
      defaultPriority: "normal",
      assignmentMode: "zammad_auto",
      fixedOwnerId: null,
      slaPolicyId: null,
      businessHoursMode: "ALWAYS",
      businessHoursCalendarId: null,
      acknowledgementTemplate: "Received",
      agentPrefix: "Agent:",
      agentIdentityPlacement: "HEADER",
      maxIdentifiers: 20,
      mediaEnabled: true,
      retentionDays: 30,
      state: "DRAFT",
      expectedRevision: 0,
    }),
    (db, a, b) =>
      new GroupsController(db).bind(request, a, key, groupBinding(b)),
  ],
  [
    "delivery retry",
    "DELIVERY_RETRY",
    (deliveryId) => ({ deliveryId }),
    (db, a) => new DeliveriesController(db, wake).retry(request, a, key),
  ],
  [
    "delivery stop retrying",
    "DELIVERY_STOP_RETRY",
    (id) => ({ id, ...stop }),
    (db, a) =>
      new DeliveriesController(db, wake).stopRetrying(request, a, key, stop),
  ],
];

for (const [name, action, input, call, serialize = JSON.stringify] of cases) {
  test(`${name} replays the same receipt for mixed-case UUIDs`, async () => {
    const mixed = id.replace("ab", "aB");
    const mixedActive = activeId.replace("cd", "Cd");
    for (const [storedId, storedActive] of [
      [id, activeId],
      [mixed, mixedActive],
    ]) {
      const db = replayDatabase(
        action,
        input(storedId, storedActive),
        serialize,
      );
      assert.deepEqual(await call(db, mixed, mixedActive), {
        ...result,
        duplicate: true,
      });
      await assert.rejects(
        () => call(db, otherId, mixedActive),
        /Idempotency key was already used/u,
      );
    }
  });
}

const operator = { subject: "synthetic-operator" };
const operatorCall = { idempotencyKey: key, operator, requestId: request.id };

test("platform and provisioning UUID fingerprints retain old spelling for replay", async () => {
  const stored = new Map();
  const queryReceipt = (action, input) => {
    if (!stored.has(action)) stored.set(action, input.requestSha256);
    assert.equal(input.requestSha256, stored.get(action));
    return result;
  };
  const repo = {
    isConfigured: () => true,
    setQuota: (input) => queryReceipt("quota", input),
    request: (_id, _reason, _duration, input) => queryReceipt("support", input),
    cancel: (_id, input) => queryReceipt("cancel", input),
    retry: (_id, input) => queryReceipt("retry", input),
    suspend: (_id, _reason, input) => queryReceipt("suspend", input),
    resume: (_id, _reason, input) => queryReceipt("resume", input),
  };
  const platform = new PlatformOperationsService(repo);
  const support = new SupportAccessService({}, repo);
  const provisioning = new TenantProvisioningService(repo, repo, {
    isOperational: () => true,
    kick: () => {},
  });
  for (const tenantId of [id, id.toUpperCase()]) {
    await platform.setQuota({
      ...operatorCall,
      tenantId,
      meter: "MEDIA_BYTES",
      period: "MONTH",
      softLimit: "100",
    });
    await support.request(
      tenantId,
      "Investigating connection health",
      900,
      operatorCall,
    );
    await support.cancel(tenantId, operatorCall);
    await provisioning.retry(tenantId, operatorCall);
    await provisioning.suspend(tenantId, "Maintenance", operatorCall);
    await provisioning.resume(tenantId, "Maintenance", operatorCall);
  }
});
