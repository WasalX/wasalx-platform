import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { canAccessSettingsTab } from "../app/places.ts";
import { listAll } from "../app/settings/setup-records.ts";
import {
  conversationFromTicket,
  conversationListInput,
  conversationListUnsupported,
  DEFAULT_CONVERSATION_FILTERS,
} from "../lib/conversation-list.ts";
import { parseConversationPage } from "../lib/conversations-contract.ts";
import { canTakeCase } from "../lib/inbox-contract.ts";
import {
  PortalWorkspaceController,
  validateWorkspaceRequest,
} from "../services/control-api/dist/portal-workspace.controller.js";

const tenantId = "10000000-0000-4000-8000-000000000001";
const operationId = "20000000-0000-4000-8000-00000000000a";
const instanceId = "11000000-0000-4000-8000-000000000001";
const owner = {
  tenantId,
  userId: "30000000-0000-4000-8000-000000000003",
  email: "owner@example.invalid",
  subject: "staff-subject",
  role: "tenant_owner",
  authenticatedAt: Math.floor(Date.now() / 1000),
  authenticationMethods: ["mfa"],
};
const actor = {
  instance_id: instanceId,
  native_user_id: "12",
  revision: 4,
  base_url: "https://case.example.test",
  service_secret_reference: "synthetic-secret",
  privacy_secret_reference: "synthetic-privacy",
};

/** What each add-on version admits (PortalDelegation::OPERATIONS). */
const ADDON_0_5_100 =
  `PRIVACY_TARGET CHECK LIST SHOW ARTICLES ARTICLE_CONTENT SOURCE_CONTEXT CREATE_OPTIONS CREATE_TICKET CREATE_RECEIPT
  ATTACHMENT REPLY UPDATE RECEIPT PREVIEW GROUP_MEDIA GROUP_REMOVE_UPLOAD REMOVE_UPLOAD GROUP_CHECK GROUP_LIST GROUP_SHOW GROUP_MESSAGES
  GROUP_CONTEXT GROUP_PARTICIPANTS GROUP_TICKETS GROUP_TEAMS GROUP_READ GROUP_SEND GROUP_REACTION GROUP_CREATE_TICKET GROUP_LINK_TICKET
  GROUP_RECEIPT GROUP_TICKET_RECEIPT GROUP_REPAIR_TICKET_LINK TEAM_LIST TEAM_SHOW TEAM_CREATE TEAM_SAVE TEAM_GRANT_SAVE TEAM_RECEIPT
  MAILBOX_LIST MAILBOX_SHOW MAILBOX_CREATE MAILBOX_SAVE MAILBOX_VERIFY_START MAILBOX_VERIFY_STATUS MAILBOX_VERIFY_RECHECK MAILBOX_ACTIVATE
  MAILBOX_PAUSE MAILBOX_RECEIPT MAILBOX_SIGNATURE_SHOW MAILBOX_SIGNATURE_SAVE`.split(
    /\s+/u,
  );
const ADDON_0_5_101 = [
  ...ADDON_0_5_100,
  ...`CONVERSATION_LIST SETUP_RECEIPT TAG_LIST TAG_CREATE TAG_SAVE TAG_DELETE CONVERSATION_TAGS_SAVE
  FIELD_LIST FIELD_CREATE FIELD_SAVE FIELD_DELETE CONVERSATION_FIELDS_SHOW CONVERSATION_FIELDS_SAVE SAVED_REPLY_LIST SAVED_REPLY_CREATE
  SAVED_REPLY_SAVE SAVED_REPLY_DELETE HOURS_LIST HOURS_CREATE HOURS_SAVE HOURS_DELETE TARGET_LIST TARGET_CREATE TARGET_SAVE TARGET_DELETE
  AVAILABILITY_SHOW AVAILABILITY_SAVE WAITING_SUMMARY REPORT_SUMMARY RATING_SHOW RATING_SAVE CONVERSATION_START_OPTIONS CONVERSATION_START
  CONVERSATION_START_RECEIPT TICKET_TEMPLATE_LIST TICKET_TEMPLATE_SEND TICKET_TEMPLATE_RECEIPT`.split(
    /\s+/u,
  ),
];
const ADDON_0_5_105 = [
  ...ADDON_0_5_101,
  "TARGET_ALERTS_SHOW",
  "TARGET_ALERTS_SAVE",
];
const ADDON_0_5_106 = [...ADDON_0_5_105, "SEARCH"];
const IDENTITY = "STATUS INITIALIZE PREPARE GRANT BIND COMPLETE RECEIPT"
  .split(" ")
  .map((name) => `IDENTITY_${name}`);

/** The add-on's ticket_summary and SHOW for a case that nobody owns. */
const ticket = {
  id: "42",
  number: "10042",
  title: "Synthetic question",
  updated_at: "2026-12-01T10:00:00.000001Z",
  state: "open",
  closed: false,
  team: "Support",
  team_id: "3",
  owner: "-",
  owner_id: "1",
  customer: "Synthetic customer",
  channel: "whatsapp",
};
const oldDetail = {
  ...ticket,
  can_update: true,
  can_reply: true,
  owner_team_id: "3",
  owners: [{ id: "12", name: "Synthetic agent" }],
  teams: [{ id: "3", name: "Support" }],
  states: [{ id: "2", name: "open", closed: false }],
  upload_constraints: {},
  recipient_delivery: null,
};

function files(directory) {
  return readdirSync(new URL(`../${directory}`, import.meta.url), {
    withFileTypes: true,
  }).flatMap((entry) =>
    entry.isDirectory()
      ? files(`${directory}/${entry.name}`)
      : /\.tsx?$/u.test(entry.name)
        ? [`${directory}/${entry.name}`]
        : [],
  );
}

function controller(t, { auditFails = false } = {}) {
  const audits = [];
  const instance = new PortalWorkspaceController(
    {
      rows: async () => [actor],
      withTenant: async (tenant, block) => {
        assert.equal(tenant, tenantId);
        return block({
          query: async (sql, values) => {
            if (/INSERT INTO audit_events/u.test(sql)) {
              if (auditFails) throw new Error("synthetic audit outage");
              audits.push({ sql, values });
            }
            return { rows: [{ privileged_reauth_minutes: 15, enabled: true }] };
          },
        });
      },
    },
    {
      resolveCredentials: async () => ({
        apiToken: "synthetic-token",
        jwtSecret: "synthetic-signing-secret",
      }),
    },
  );
  const previous = {
    OIDC_ISSUER: process.env.OIDC_ISSUER,
    OIDC_AUDIENCE: process.env.OIDC_AUDIENCE,
  };
  Object.assign(process.env, {
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "wasalx-api",
  });
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  return {
    audits,
    run: (operation, input) =>
      instance.execute(
        { id: "request-1", principal: owner },
        { operation, input },
      ),
  };
}
const answer = (t, body, init) =>
  t.mock.method(globalThis, "fetch", async () => Response.json(body, init));

test("every operation a screen names is admitted by the control service and the add-on", () => {
  const known = new Set([...ADDON_0_5_106, ...IDENTITY]);
  const named = new Set(
    ["app", "lib"]
      .flatMap(files)
      .flatMap((file) =>
        [
          ...readFileSync(
            new URL(`../${file}`, import.meta.url),
            "utf8",
          ).matchAll(
            /"((?:TAG|FIELD|SAVED_REPLY|HOURS|TARGET|RATING|REPORT|WAITING|AVAILABILITY|CONVERSATION|TICKET_TEMPLATE|SETUP|TEAM|MAILBOX|GROUP|IDENTITY)_(?:[A-Z]+_)*(?:LIST|SHOW|CREATE|SAVE|DELETE|RECEIPT|SUMMARY|OPTIONS|START|SEND|READ|MESSAGES|PARTICIPANTS|TICKETS|TEAMS))"/gu,
          ),
        ].map(([, operation]) => operation),
      ),
  );
  assert.ok(named.size > 40, "the scan still finds the screens' operations");
  for (const operation of named) {
    assert.ok(known.has(operation), `${operation} has no add-on handler`);
    assert.doesNotThrow(
      () => validateWorkspaceRequest({ operation, input: {} }),
      operation,
    );
  }
  for (const operation of known)
    assert.doesNotThrow(
      () => validateWorkspaceRequest({ operation, input: {} }),
      operation,
    );
  assert.throws(() =>
    validateWorkspaceRequest({ operation: "TAG_PURGE", input: {} }),
  );
});

test("the previous add-on refuses each new operation without an unknown outcome or an audit entry", async (t) => {
  for (const operation of ADDON_0_5_106.filter(
    (name) =>
      !ADDON_0_5_100.includes(name) && !/^(?:HOURS|TARGET)_DELETE$/u.test(name),
  )) {
    const { audits, run } = controller(t);
    const native = answer(
      t,
      { code: "INVALID_WORKSPACE_REQUEST" },
      { status: 400 },
    );
    await assert.rejects(
      () => run(operation, { operation_id: operationId }),
      (error) => error.getStatus() === 400,
      operation,
    );
    assert.deepEqual(audits, []);
    native.mock.restore();
  }
  assert.equal(conversationListUnsupported(400), true);
  assert.equal(conversationListUnsupported(503), false);
});

test("a case from the previous add-on's list shows no owner instead of a dash", () => {
  const row = conversationFromTicket(ticket);
  assert.deepEqual([row.owner, row.owner_id, row.mine], [null, null, false]);
  const owned = conversationFromTicket({
    ...ticket,
    owner: "Synthetic agent",
    owner_id: "12",
  });
  assert.deepEqual([owned.owner, owned.owner_id], ["Synthetic agent", "12"]);
  assert.equal(
    parseConversationPage({
      items: [
        {
          ...row,
          preview: "Synthetic",
          last_sender: "customer",
          connection_name: "Main line",
        },
      ],
      next_cursor: null,
      counts: { waiting: 0, mine: 0, all: 1 },
    }).items[0].id,
    "42",
  );
});

test("assign to me is offered only to a named person who may own the case", () => {
  assert.equal(
    canTakeCase(oldDetail),
    false,
    "the previous add-on does not say who is signed in",
  );
  assert.equal(canTakeCase({ ...oldDetail, viewer_id: "12" }), true);
  assert.equal(
    canTakeCase({ ...oldDetail, viewer_id: "13" }),
    false,
    "no full access to this team",
  );
});

test("pasted tabs and line breaks do not make the conversation search invalid", () => {
  const query = (text) =>
    conversationListInput(DEFAULT_CONVERSATION_FILTERS, text, 25).query;
  assert.equal(query(" Synthetic\tcustomer\r\n42 "), "Synthetic customer 42");
  assert.equal(query("\n\t"), undefined);
});

test("a list whose cursor never ends stops", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      listAll(async () => {
        calls++;
        return { items: [], next_cursor: "synthetic" };
      }, "TAG_LIST"),
    /does not end/u,
  );
  assert.equal(calls, 50);
});

test("conversation setup sections follow the inbox service's own role rule", () => {
  for (const tab of ["hours", "targets", "replies", "tags", "rating"]) {
    assert.equal(canAccessSettingsTab(tab, "auditor", false), false, tab);
    for (const role of ["tenant_owner", "tenant_admin", "supervisor"])
      assert.equal(
        canAccessSettingsTab(tab, role, false),
        true,
        `${tab} ${role}`,
      );
  }
});

test("each saved administrative change leaves one redacted audit entry, also when its receipt is what confirms it", async (t) => {
  const changes = [
    [
      "TAG_SAVE",
      { tag_id: "7", name: "Private name", expected_version: "1" },
      { state: "APPLIED", id: "7" },
      "settings.conversation_setup_changed",
      { tag_id: "7" },
    ],
    [
      "RATING_SAVE",
      { question_en: "Private question" },
      { state: "APPLIED", version: "2" },
      "settings.conversation_setup_changed",
      {},
    ],
    [
      "TEAM_CREATE",
      { name: "Private name" },
      { state: "APPLIED", team_id: "9" },
      "team.support_team_changed",
      { team_id: "9" },
    ],
    [
      "MAILBOX_SAVE",
      { mailbox_id: "11", credentials: { password: "synthetic" } },
      { state: "APPLIED", mailbox_id: "11" },
      "settings.customer_email_changed",
      { mailbox_id: "11" },
    ],
  ];
  for (const [operation, input, result, action, target] of changes)
    for (const recovered of [false, true]) {
      const { audits, run } = controller(t);
      const native = answer(t, result);
      if (recovered)
        await run(
          operation.startsWith("TEAM_")
            ? "TEAM_RECEIPT"
            : operation.startsWith("MAILBOX_")
              ? "MAILBOX_RECEIPT"
              : "SETUP_RECEIPT",
          {
            ...target,
            operation_id: operationId,
            kind: operation,
            cancel_if_missing: false,
          },
        );
      else await run(operation, { ...input, operation_id: operationId });
      assert.equal(audits.length, 1, operation);
      assert.match(audits[0].sql, /WHERE NOT EXISTS/u);
      assert.deepEqual(audits[0].values, [
        tenantId,
        owner.userId,
        action,
        "zammad_instance",
        instanceId,
        { operation, operation_id: operationId, ...target },
        "request-1",
        operationId,
      ]);
      native.mock.restore();
    }
  for (const state of ["UNKNOWN", "CANCELLED"]) {
    const { audits, run } = controller(t);
    const native = answer(t, { state });
    await run("SETUP_RECEIPT", {
      operation_id: operationId,
      kind: "TAG_SAVE",
      cancel_if_missing: false,
    });
    assert.deepEqual(audits, []);
    native.mock.restore();
  }
});

test("a saved change that could not be audited asks for its receipt instead of reporting success", async (t) => {
  const { run } = controller(t, { auditFails: true });
  answer(t, { state: "APPLIED", id: "7" });
  await assert.rejects(
    () => run("TAG_SAVE", { tag_id: "7", operation_id: operationId }),
    (error) =>
      error.getStatus() === 503 &&
      error.getResponse().code === "WORKSPACE_OUTCOME_UNKNOWN",
  );
});
