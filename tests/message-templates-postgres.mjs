import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MessageTemplatesService } from "../services/control-api/dist/message-templates.service.js";
import { MetaGroupsClientFactory } from "../services/control-api/dist/meta-groups.client.js";
import { MetaGroupsService } from "../services/control-api/dist/meta-groups.service.js";
import { admitMetaTemplateSafety } from "../services/control-api/dist/meta-template-ingress.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { createMetaTemplatePreparationFixture } from "./meta-template-preparation-fixture-postgres.mjs";

const refusedWith = (code) => (error) => {
  assert.equal(error.getStatus?.(), 409, String(error));
  assert.equal(error.getResponse().code, code);
  return true;
};
const secretText = "Private customer sentence";
const draft = (changes = {}, content = {}) => ({
  name: "order_ready",
  language: "ar",
  category: "UTILITY",
  content: {
    header: null,
    body: `${secretText} {{1}} is ready.`,
    examples: ["42"],
    footer: null,
    buttons: [],
    ...content,
  },
  ...changes,
});

/** Real roles, row-level security, credential guards and webhook routes. Meta is a
 * local stand-in that keeps templates the way the documented API does. */
export async function verifyMessageTemplates(options) {
  const f = await createMetaTemplatePreparationFixture(options);
  const previousFetch = globalThis.fetch,
    environment = { ...process.env };
  process.env.META_GRAPH_VERSION = "v24.0";
  process.env.META_GRAPH_BASE_URL = "https://graph.facebook.com";
  const {
    tenantId,
    targetConnectionId: numberId,
    targetProviderId: accountId,
  } = f;
  const database = { withTenant: (tenant, run) => f.tx(f.app, tenant, run) };
  const credentials = {
    resolveAccessToken: async () => "synthetic-template-target-token",
  };
  const service = new MessageTemplatesService(
    database,
    new MetaGroupsService(database, credentials, new MetaGroupsClientFactory()),
  );
  const request = f.request;

  const held = new Map(),
    traffic = [];
  let nextId = 7001,
    mode = "normal",
    beforeAnswer;
  const refusal = (code, subcode) =>
    Response.json(
      {
        error: {
          code,
          error_subcode: subcode,
          message: "private provider diagnostic",
        },
      },
      { status: 400 },
    );
  globalThis.fetch = async (raw, init) => {
    const url = new URL(String(raw)),
      path = url.pathname.replace("/v24.0", "");
    assert.equal(url.origin, "https://graph.facebook.com");
    assert.equal(
      init.headers.authorization,
      "Bearer synthetic-template-target-token",
    );
    traffic.push(
      `${init.method} ${path === `/${accountId}/message_templates` ? "list" : path}`,
    );
    if (init.method === "GET") {
      assert.equal(path, `/${accountId}/message_templates`);
      return Response.json({
        data: [...held.values()].filter((item) =>
          item.name.startsWith(url.searchParams.get("name")),
        ),
      });
    }
    if (mode === "refuse") return refusal(100, 2388293);
    if (mode === "offline") throw new TypeError("Synthetic outage before Meta");
    const body = JSON.parse(init.body);
    let answer;
    if (path === `/${accountId}/message_templates`) {
      assert.equal(body.parameter_format, "POSITIONAL");
      const item = {
        id: String(nextId++),
        name: body.name,
        language: body.language,
        category: body.category,
        status: "PENDING",
        parameter_format: "POSITIONAL",
        rejected_reason: "NONE",
        components: body.components,
      };
      held.set(item.id, item);
      answer = { id: item.id, status: item.status, category: item.category };
    } else {
      const item = held.get(path.slice(1));
      assert.ok(item, path);
      Object.assign(item, body, { status: "PENDING" });
      answer = { success: true };
    }
    await beforeAnswer?.();
    if (mode === "lost") throw new TypeError("Synthetic lost answer");
    return Response.json(answer);
  };
  const event = (name, value, time) =>
    admitMetaTemplateSafety(
      Object.assign(Object.create(DatabaseService.prototype), {
        pool: f.app,
        resolveMetaLifecycleRoutes: async (account, app) =>
          (
            await f.app.query(
              "SELECT * FROM app.resolve_meta_lifecycle_routes($1,$2)",
              [account, app],
            )
          ).rows,
        withTenant: database.withTenant,
      }),
      {
        object: "whatsapp_business_account",
        entry: [
          {
            id: accountId,
            time,
            changes: [
              {
                field: "message_template_status_update",
                value: {
                  message_template_id: 7001,
                  message_template_name: name,
                  message_template_language: "ar",
                  ...value,
                },
              },
            ],
          },
        ],
      },
      f.appId,
    );
  const audits = async (id) =>
    (
      await f.tx(f.app, tenantId, (client) =>
        client.query(
          "SELECT action,actor_type,previous_value,new_value FROM audit_events WHERE tenant_id=$1 AND target_type='message_template' AND target_id=$2 ORDER BY created_at,id",
          [tenantId, id],
        ),
      )
    ).rows;
  const now = () => Math.floor(Date.now() / 1000);

  try {
    // Drafts: rules, one name per language, revision guard, paging.
    await assert.rejects(
      service.create(
        request,
        draft({}, { body: "{{1}} first", examples: ["x"] }),
      ),
      (error) => {
        assert.deepEqual(error.getResponse().problems, {
          body: { code: "BLANK_AT_EDGE" },
        });
        return true;
      },
    );
    const first = await service.create(request, draft());
    assert.deepEqual([first.revision, first.submissions], [1, []]);
    await assert.rejects(
      service.create(request, draft()),
      refusedWith("TEMPLATE_NAME_USED"),
    );
    const second = await service.create(request, draft({ language: "en" }));
    const pageOne = await service.list(request, { limit: "1" });
    assert.deepEqual(
      pageOne.items.map((item) => item.id),
      [second.id],
    );
    const pageTwo = await service.list(request, {
      limit: "1",
      cursor: pageOne.next_cursor,
    });
    assert.deepEqual(
      [pageTwo.items.map((item) => item.id), pageTwo.next_cursor],
      [[first.id], null],
    );
    await assert.rejects(
      service.update(request, second.id, {
        ...draft({ language: "ar" }),
        expectedRevision: 1,
      }),
      refusedWith("TEMPLATE_NAME_USED"),
    );
    assert.equal(
      (
        await service.update(request, second.id, {
          ...draft({ language: "en", category: "MARKETING" }),
          expectedRevision: 1,
        })
      ).revision,
      2,
    );
    await assert.rejects(
      service.update(request, second.id, {
        ...draft({ language: "en" }),
        expectedRevision: 1,
      }),
      refusedWith("TEMPLATE_CHANGED"),
    );
    await service.remove(request, second.id);
    await assert.rejects(service.remove(request, second.id), { status: 404 });

    // Another workspace sees and changes nothing.
    const foreign = {
      ...request,
      principal: { ...request.principal, tenantId: randomUUID() },
    };
    assert.deepEqual((await service.list(foreign, {})).items, []);
    await assert.rejects(
      service.update(foreign, first.id, { ...draft(), expectedRevision: 1 }),
      { status: 404 },
    );
    await assert.rejects(
      service.submit(foreign, first.id, {
        connectionId: numberId,
        expectedRevision: 1,
      }),
      { status: 404 },
    );
    for (const table of ["message_templates", "message_template_submissions"])
      assert.deepEqual(
        (
          await f.admin.query(
            "SELECT relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid=$1::regclass",
            [table],
          )
        ).rows,
        [{ relrowsecurity: true, relforcerowsecurity: true }],
      );

    // A number that is not working receives nothing.
    const submit = (revision, id = first.id) =>
      service.submit(request, id, {
        connectionId: numberId,
        expectedRevision: revision,
      });
    const check = (id = first.id) =>
      service.check(request, id, { connectionId: numberId });
    await assert.rejects(submit(1), refusedWith("TEMPLATE_NUMBER_UNAVAILABLE"));
    await withFixtureTenant(f.admin, tenantId, async () => {
      await f.admin.query(
        "UPDATE connections SET state='WORKING' WHERE tenant_id=$1 AND id=$2",
        [tenantId, numberId],
      );
      await f.admin.query(
        "UPDATE provider_sessions SET state='WORKING' WHERE tenant_id=$1 AND id=$2",
        [tenantId, f.targetSessionId],
      );
      await f.admin.query(
        "UPDATE webhook_routes SET state='ACTIVE' WHERE tenant_id=$1 AND connection_id=$2",
        [tenantId, numberId],
      );
    });
    await assert.rejects(check(), refusedWith("TEMPLATE_NOT_SENT"));
    assert.deepEqual(traffic, []);

    // Refused by Meta: the reason is a known word, never Meta's text.
    mode = "refuse";
    let view = await submit(1);
    assert.deepEqual(
      [
        view.submissions[0].state,
        view.submissions[0].error,
        view.submissions[0].status,
      ],
      ["FAILED", "TOO_MANY_BLANKS", null],
    );

    // The answer is lost. Nothing is sent again until Meta was asked.
    mode = "lost";
    view = await submit(1);
    assert.equal(view.submissions[0].state, "OUTCOME_UNKNOWN");
    const sent = traffic.length;
    await assert.rejects(submit(1), refusedWith("TEMPLATE_CHECK_FIRST"));
    assert.equal(traffic.length, sent);
    mode = "normal";
    view = await check();
    assert.deepEqual(
      [
        view.submissions[0].state,
        view.submissions[0].status,
        view.submissions[0].error,
      ],
      ["SUBMITTED", "PENDING", null],
    );
    const settled = traffic.length;
    assert.equal((await submit(1)).submissions[0].state, "SUBMITTED");
    assert.equal(traffic.length, settled, "The same text is sent once");
    await assert.rejects(
      service.remove(request, first.id),
      refusedWith("TEMPLATE_SENT"),
    );

    // Meta's signed events move the status; late and unrelated ones do not.
    assert.equal(
      (
        await event(
          "order_ready",
          { event: "REJECTED", reason: "INVALID_FORMAT" },
          now() + 5,
        )
      ).accepted,
      1,
    );
    view = (await service.list(request, {})).items[0];
    assert.deepEqual(
      [view.submissions[0].status, view.submissions[0].reason],
      ["REJECTED", "INVALID_FORMAT"],
    );
    await event("order_ready", { event: "APPROVED" }, now() - 600);
    await event("order_ready", { event: "FLAGGED" }, now() + 6);
    await event("another_name", { event: "APPROVED" }, now() + 6);
    assert.equal(
      (await service.list(request, {})).items[0].submissions[0].status,
      "REJECTED",
    );

    // A rejected template is corrected and sent again as an edit of the same template.
    await assert.rejects(
      service.update(request, first.id, {
        ...draft({ name: "renamed" }),
        expectedRevision: 1,
      }),
      refusedWith("TEMPLATE_NAME_LOCKED"),
    );
    view = await service.update(request, first.id, {
      ...draft({}, { body: "Order {{1}} is ready now." }),
      expectedRevision: 1,
    });
    assert.equal(view.submissions[0].current, false);
    // Meta approves while it is still answering; the approval is not overwritten.
    beforeAnswer = () =>
      event("order_ready", { event: "APPROVED" }, now() + 10);
    view = await submit(2);
    beforeAnswer = undefined;
    assert.deepEqual(
      [
        view.submissions[0].state,
        view.submissions[0].status,
        view.submissions[0].current,
      ],
      ["SUBMITTED", "APPROVED", true],
    );
    assert.ok(traffic.includes("POST /7001"));
    assert.equal(held.size, 1);

    // The category of an approved template stays; a template in review cannot change.
    await service.update(request, first.id, {
      ...draft({ category: "MARKETING" }),
      expectedRevision: 2,
    });
    await assert.rejects(submit(3), refusedWith("TEMPLATE_CATEGORY_LOCKED"));
    await event("order_ready", { event: "PENDING" }, now() + 11);
    await assert.rejects(submit(3), refusedWith("TEMPLATE_STATUS_LOCKED"));

    // Deleted at Meta: the next check says so.
    held.clear();
    await withFixtureTenant(f.admin, tenantId, () =>
      f.admin.query(
        "UPDATE message_template_submissions SET provider_status_at=now()-interval '1 minute' WHERE tenant_id=$1",
        [tenantId],
      ),
    );
    assert.equal((await check()).submissions[0].status, "DELETED");

    // A request that never reached Meta, and a name that Meta already has with other text.
    const third = await service.create(
      request,
      draft({ name: "visit_reminder" }),
    );
    mode = "offline";
    assert.equal(
      (await submit(1, third.id)).submissions[0].state,
      "OUTCOME_UNKNOWN",
    );
    assert.deepEqual(
      (await check(third.id)).submissions.map((item) => [
        item.state,
        item.error,
      ]),
      [["FAILED", "NOT_RECEIVED"]],
    );
    assert.equal(
      (await submit(1, third.id)).submissions[0].state,
      "OUTCOME_UNKNOWN",
    );
    held.set("8001", {
      id: "8001",
      name: "visit_reminder",
      language: "ar",
      category: "UTILITY",
      status: "APPROVED",
      components: [{ type: "BODY", text: "Other" }],
    });
    assert.deepEqual(
      (await check(third.id)).submissions.map((item) => [
        item.state,
        item.error,
        item.status,
      ]),
      [["FAILED", "NAME_TAKEN", null]],
    );
    // A process that stopped mid-request leaves a row that turns unknown by itself.
    await withFixtureTenant(f.admin, tenantId, () =>
      f.admin.query(
        "UPDATE message_template_submissions SET state='RUNNING',error_code=NULL,expires_at=now()+interval '1 minute' WHERE tenant_id=$1 AND template_id=$2",
        [tenantId, third.id],
      ),
    );
    await assert.rejects(submit(1, third.id), refusedWith("TEMPLATE_BUSY"));
    await withFixtureTenant(f.admin, tenantId, () =>
      f.admin.query(
        "UPDATE message_template_submissions SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND template_id=$2",
        [tenantId, third.id],
      ),
    );
    await assert.rejects(
      submit(1, third.id),
      refusedWith("TEMPLATE_CHECK_FIRST"),
    );

    // Every step is recorded, and none of them holds the message or Meta's text.
    const trail = await audits(first.id);
    assert.deepEqual(
      trail.map((row) => row.action),
      [
        "template.created",
        "template.submission_started",
        "template.submission_failed",
        "template.submission_started",
        "template.submission_interrupted",
        "template.submitted",
        "template.status_changed",
        "template.updated",
        "template.submission_started",
        "template.status_changed",
        "template.submitted",
        "template.updated",
        "template.status_changed",
        "template.status_changed",
      ],
    );
    assert.equal(trail[6].actor_type, "SYSTEM");
    const recorded = JSON.stringify([
      trail,
      await audits(third.id),
      await audits(second.id),
    ]);
    assert.doesNotMatch(
      recorded,
      new RegExp(`${secretText}|private provider|is ready`, "u"),
    );
    return {
      verified: [
        "drafts",
        "isolation",
        "submission",
        "lost answers",
        "signed status events",
        "edits",
        "audit",
      ],
    };
  } finally {
    globalThis.fetch = previousFetch;
    for (const key of ["META_GRAPH_VERSION", "META_GRAPH_BASE_URL"])
      if (environment[key] === undefined) delete process.env[key];
      else process.env[key] = environment[key];
    await f.close();
  }
}
