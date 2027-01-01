import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { AccessRequestLifecycleService } from "../services/control-api/dist/access-request-lifecycle.service.js";
import { PlatformOperationsRepository } from "../services/control-api/dist/platform-operations.repository.js";
import { PlatformOperationsService } from "../services/control-api/dist/platform-operations.service.js";
import { TenantProvisioningRepository } from "../services/control-api/dist/tenant-provisioning.repository.js";
import { TenantProvisioningService, requestHash } from "../services/control-api/dist/tenant-provisioning.service.js";

const submit = "SELECT app.submit_access_request($1,$2,$3,$4,$5,$6)";
const list =
  "SELECT app.operator_list_access_requests($1,$2,$3,$4,$5) AS result";
const setState =
  "SELECT app.operator_set_access_request_state($1,$2,$3,$4,$5) AS result";
const remove = "SELECT app.operator_delete_access_request($1,$2,$3) AS result";

// Synthetic people only. Covers who may reach the queue, one open request per address, paging, review and retention.
export async function verifyAccessRequests(adminUrl, appUrl, platformUrl, provisioningUrl, release) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const operator = new Client({
    connectionString: platformUrl,
    options: "-c role=wasalx_platform_operations_client",
  });
  await Promise.all([admin.connect(), app.connect(), operator.connect()]);
  const run = randomUUID().slice(0, 8);
  const actor = `access-request-operator-${run}`;
  const person = (name) => [
    "Synthetic Person",
    `${name}-${run}@example.invalid`,
    "Example Organization",
    "6-20",
    null,
    "en",
  ];
  const stored = async (name) =>
    (
      await admin.query(
        "SELECT * FROM public.access_requests WHERE email=$1 ORDER BY received_at,id",
        [person(name)[1]],
      )
    ).rows;
  const resetBudget = () =>
    admin.query("UPDATE public.access_request_budget SET minute=0,used=0");
  try {
    await admin.query("DELETE FROM public.access_requests");
    await resetBudget();

    // The public role can add a request and nothing else.
    await app.query(submit, person("first"));
    await app.query(submit, [
      ...person("first").slice(0, 2),
      "Different Organization",
      "51+",
      "second try",
      "ar",
    ]);
    const [first, ...duplicates] = await stored("first");
    assert.equal(duplicates.length, 0);
    assert.equal(
      first.organization,
      "Example Organization",
      "a second visitor cannot change an open request",
    );
    for (const [client, sql, values] of [
      [app, "SELECT * FROM public.access_requests", []],
      [app, list, [actor, "r", true, null, null]],
      [app, remove, [first.id, actor, "r"]],
      [operator, "SELECT * FROM public.access_requests", []],
      [operator, submit, person("forged")],
    ])
      await assert.rejects(
        client.query(sql, values),
        (error) => error.code === "42501",
        sql,
      );
    await assert.rejects(
      app.query(submit, [...person("bad").slice(0, 3), "lots", null, "en"]),
      (error) => error.code === "23514",
    );

    // Review: optimistic version, replay of a lost response, and no change after closing.
    const contacted = (
      await operator.query(setState, [first.id, 1, "CONTACTED", actor, "r1"])
    ).rows[0].result;
    assert.deepEqual(contacted, {
      id: first.id,
      state: "CONTACTED",
      version: 2,
    });
    assert.deepEqual(
      (await operator.query(setState, [first.id, 1, "CONTACTED", actor, "r2"]))
        .rows[0].result,
      contacted,
    );
    await assert.rejects(
      operator.query(setState, [first.id, 0, "CONTACTED", actor, "r3-stale"]),
      (error) => error.code === "40001",
    );
    await assert.rejects(
      operator.query(setState, [first.id, 1, "ACCEPTED", actor, "r3"]),
      (error) => error.code === "55000",
    );
    await assert.rejects(
      operator.query(setState, [first.id, 2, "ACCEPTED", actor, "r4"]),
      (error) => error.code === "55000",
    );
    await operator.query(
      "SELECT app.operator_decline_access_request($1,$2,$3,$4,$5)",
      [first.id, 2, "decline-key", actor, "r4-decline"],
    );
    await assert.rejects(
      operator.query(setState, [first.id, 3, "CONTACTED", actor, "r5-closed"]),
      (error) => error.code === "40001",
    );
    await assert.rejects(
      operator.query(setState, [first.id, 3, "DECLINED", actor, "r5"]),
      (error) => error.code === "55000",
    );
    await assert.rejects(
      operator.query(setState, [randomUUID(), 1, "ACCEPTED", actor, "r6"]),
      (error) => error.code === "P0002",
    );
    await app.query(submit, person("first"));
    assert.equal(
      (await stored("first")).length,
      2,
      "a closed request does not block a new one",
    );

    // Paging visits every open request once.
    await admin.query(`INSERT INTO public.access_requests(full_name,email,organization,team_size,locale,received_at)
      SELECT 'Synthetic Person','page-'||n||'-${run}@example.invalid','Example','1-5','en',now()-interval '1 hour' FROM generate_series(1,60) n`);
    const seen = [];
    let cursor = [null, null];
    do {
      const page = (
        await operator.query(list, [actor, "page", true, ...cursor])
      ).rows[0].result;
      seen.push(...page.items.map((item) => item.id));
      cursor = page.next_cursor?.split("_") ?? null;
    } while (cursor);
    assert.equal(seen.length, 61);
    assert.equal(new Set(seen).size, 61);
    const closed = (
      await operator.query(list, [actor, "closed", false, null, null])
    ).rows[0].result;
    assert.deepEqual(
      closed.items.map((item) => [item.id, item.state]),
      [[first.id, "DECLINED"]],
    );

    // The shared budget stops a flood.
    await resetBudget();
    await admin.query(
      "UPDATE public.access_request_budget SET minute=floor(extract(epoch FROM now())/60)::bigint+5,used=20",
    );
    await assert.rejects(
      app.query(submit, person("flood")),
      (error) => error.code === "54000",
    );
    await resetBudget();

    // Retention and deletion.
    await admin.query(
      "UPDATE public.access_requests SET closed_at=now()-interval '91 days' WHERE id=$1",
      [first.id],
    );
    await admin.query(
      "UPDATE public.access_requests SET received_at=now()-interval '366 days' WHERE email=$1",
      [`page-1-${run}@example.invalid`],
    );
    await app.query("SELECT app.purge_access_requests()");
    assert.equal(
      (await admin.query("SELECT count(*)::int n FROM public.access_requests"))
        .rows[0].n,
      60,
    );
    const [open] = await stored("first");
    await operator.query(remove, [open.id, actor, "delete"]);
    await operator.query(remove, [open.id, actor, "delete-again"]);
    assert.equal((await stored("first")).length, 0);

    const audit = (
      await admin.query(
        "SELECT action,target_id,safe_metadata FROM public.platform_operations_audit_events WHERE operator_subject=$1",
        [actor],
      )
    ).rows;
    const count = (action) =>
      audit.filter((row) => row.action === action).length;
    assert.deepEqual(
      [count("access_request.state_changed"), count("access_request.declined"), count("access_request.deleted")],
      [1, 1, 1],
    );
    assert.ok(count("access_request.listed") >= 3);
    assert.doesNotMatch(
      JSON.stringify(audit),
      /example\.invalid|Synthetic Person/u,
      "audit rows hold no personal data",
    );

    assert.match(
      (await app.query("SELECT app.public_messaging_state() AS state")).rows[0]
        .state,
      /^(?:operational|degraded|outage|unused)$/u,
    );
    await verifyPublicSite(admin, app, operator, `public-site-${run}`);
    await verifyApprovalRecovery({admin,app,platformUrl,provisioningUrl,release,actor});
  } finally {
    await admin
      .query("DELETE FROM public.public_site_versions")
      .catch(() => undefined);
    await admin
      .query("DELETE FROM public.access_requests")
      .catch(() => undefined);
    await Promise.all([admin.end(), app.end(), operator.end()]);
  }
}

// Who may edit the public text, versions, scheduled dates and the audit record.
async function verifyPublicSite(admin, app, operator, actor) {
  const save =
    "SELECT app.operator_save_public_site($1,$2,$3::jsonb,$4::date,$5,$6) AS result";
  const live = async () =>
    (await app.query("SELECT app.public_site() AS site")).rows[0].site;
  const text = (words) => JSON.stringify({ en: words, ar: words });
  const { today, tomorrow } = (
    await admin.query(
      "SELECT (now() AT TIME ZONE 'UTC')::date::text today,((now() AT TIME ZONE 'UTC')::date+1)::text tomorrow",
    )
  ).rows[0];
  await admin.query("DELETE FROM public.public_site_versions");
  assert.deepEqual(await live(), {});
  for (const [client, sql, values] of [
    [app, "SELECT * FROM public.public_site_versions", []],
    [app, save, ["terms", 0, text("forged"), today, actor, "r"]],
    [app, "SELECT app.operator_public_site()", []],
    [operator, "SELECT * FROM public.public_site_versions", []],
    [operator, "UPDATE public.public_site_versions SET version=9", []],
  ])
    await assert.rejects(
      client.query(sql, values),
      (error) => error.code === "42501",
      sql,
    );

  const first = ["terms", 0, text("one"), today, actor, "r1"];
  assert.deepEqual((await operator.query(save, first)).rows[0].result, {
    version: 1,
  });
  // A repeat after a lost response changes nothing. A different change on the old version is refused.
  assert.equal((await operator.query(save, first)).rows[0].result.version, 1);
  await assert.rejects(
    operator.query(save, ["terms", 0, text("two"), today, actor, "r2"]),
    (error) => error.code === "40001",
  );
  await assert.rejects(
    operator.query(save, ["terms", 1, text("two"), "2020-01-01", actor, "r3"]),
    (error) => error.code === "22008",
  );
  await assert.rejects(
    operator.query(save, ["terms", 1, text("two"), null, actor, "r4"]),
    (error) => error.code === "23514",
  );

  // A later date waits its turn, while company details apply at once.
  await operator.query(save, ["terms", 1, text("two"), tomorrow, actor, "r5"]);
  await operator.query(save, [
    "company",
    0,
    JSON.stringify({ registrationNumber: "1" }),
    null,
    actor,
    "r6",
  ]);
  const shown = await live();
  assert.deepEqual(
    [shown.terms.version, shown.terms.effectiveFrom, shown.company.content],
    [1, today, { registrationNumber: "1" }],
  );
  const edited = (
    await operator.query("SELECT app.operator_public_site() AS site")
  ).rows[0].site;
  assert.deepEqual(
    [edited.live.terms.version, edited.latest.terms.version],
    [1, 2],
  );
  const history = (
    await operator.query(
      "SELECT app.operator_public_site_history('terms',NULL) AS page",
    )
  ).rows[0].page;
  assert.deepEqual(
    [history.items.map((item) => item.version), history.nextCursor],
    [[2, 1], null],
  );
  const version = "SELECT app.operator_public_site_version('terms',$1) AS v";
  assert.equal(
    (await operator.query(version, [1])).rows[0].v.content.en,
    "one",
  );
  await assert.rejects(
    operator.query(version, [9]),
    (error) => error.code === "P0002",
  );
  assert.deepEqual(
    (
      await admin.query(
        "SELECT target_id,safe_metadata FROM public.platform_operations_audit_events WHERE operator_subject=$1 AND action='public_site.version_saved' ORDER BY request_id",
        [actor],
      )
    ).rows,
    [
      {
        target_id: "terms",
        safe_metadata: { version: 1, effective_from: today },
      },
      {
        target_id: "terms",
        safe_metadata: { version: 2, effective_from: tomorrow },
      },
      { target_id: "company", safe_metadata: { version: 1 } },
    ],
  );
}

// Use the actual repositories, independent transactions and CI's isolated
// database. Only the identity provider, token envelope and worker are synthetic.
async function verifyApprovalRecovery({ admin, app, platformUrl, provisioningUrl, release, actor }) {
  const config = {
    PLATFORM_OPERATIONS_DATABASE_URL: platformUrl,
    PROVISIONING_DATABASE_URL: provisioningUrl,
    WORKSPACE_REGIONS: "original",
    ZAMMAD_IMAGE_BY_VERSION_JSON: JSON.stringify({ "7.1.3": release.images.zammad }),
    WASALX_ZAMMAD_PACKAGE_VERSION: release.packageVersion,
    WASALX_ZAMMAD_PACKAGE_SHA256: release.packageSha256,
    ZAMMAD_CONFIGURATOR_IMAGE: release.images.configurator,
    ZAMMAD_NGINX_IMAGE: release.images.nginx,
    ZAMMAD_REDIS_IMAGE: release.images.redis,
    ZAMMAD_MEMCACHED_IMAGE: release.images.memcached,
  };
  const previous = Object.entries(config).map(([name]) => [name, process.env[name]]);
  Object.assign(process.env, config);
  const platform = new PlatformOperationsRepository();
  const repository = new TenantProvisioningRepository();
  const operations = new PlatformOperationsService(platform);
  let issued = 0;
  const provisioning = new TenantProvisioningService(
    repository,
    { isConfigured: () => true },
    { isOperational: () => true, kick() {} },
    { enabled: true, reserve: async (email) => requestHash(email) },
    {
      issue() {
        issued++;
        return { tokenHash: requestHash(randomUUID()), ciphertext: Buffer.alloc(256, 1), keyVersion: "v1" };
      },
    },
  );
  const lifecycle = new AccessRequestLifecycleService(operations, provisioning);
  const operator = { subject: actor };
  const call = { operator, requestId: "recovery" };
  const conflict = (error) => error.getStatus() === 409;
  const forbidden = (error) => error.getStatus() === 403;
  const seed = async () => {
    const id = "ab" + randomUUID().slice(2),
      key = randomUUID();
    await admin.query(
      `INSERT INTO public.access_requests(id,full_name,email,organization,team_size,locale)
      VALUES($1,'Synthetic Owner',$2,'Synthetic Workspace','1-5','ar')`,
      [id, `${id}@example.invalid`],
    );
    const choices = {
      slug: `workspace-${id}`,
      retentionDays: 123,
      deployment: { region: "original", resourceProfile: "medium", zammadVersion: "7.1.3" },
    };
    const hash = requestHash({ action: "APPROVE", requestId: id, ...choices });
    return { id, key, choices, hash };
  };
  const begin = ({ id, key, choices, hash }) =>
    operations.beginAccessRequestApproval(id, 1, key, hash, operator, "start", choices);
  const verifyLinked = async ({ id, key, choices }, tenant) => {
    const { rows } = await admin.query(
      `SELECT ar.state,ar.version::int,ar.tenant_id,t.slug,t.retention_days,
        (op.spec->'deployment')-'release' AS deployment,i.create_idempotency_key,outbox.idempotency_key
      FROM public.access_requests ar JOIN public.tenants t ON ar.tenant_id=t.id
      JOIN public.provisioning_operations op ON op.tenant_id=t.id
      JOIN public.tenant_invitations i ON i.tenant_id=t.id
      JOIN public.tenant_invitation_email_outbox outbox ON outbox.invitation_id=i.id
      WHERE ar.id=$1`,
      [id],
    );
    assert.deepEqual(rows, [
      {
        state: "ACCEPTED",
        version: 3,
        tenant_id: tenant,
        slug: choices.slug,
        retention_days: choices.retentionDays,
        deployment: choices.deployment,
        create_idempotency_key: key,
        idempotency_key: key,
      },
    ]);
    const owners = await admin.query("SELECT tenant_id FROM public.tenant_invitations WHERE email=$1", [
      `${id}@example.invalid`,
    ]);
    assert.deepEqual(owners.rows, [{ tenant_id: tenant }]);
    const audit = (
      await admin.query(
        `SELECT action,safe_metadata FROM public.platform_operations_audit_events
      WHERE target_id IN ($1,$2)`,
        [id, tenant],
      )
    ).rows;
    for (const event of [
      "access_request.approval_started",
      "access_request.accepted",
      "tenant.provisioning_linked",
    ]) {
      assert.equal(audit.filter((row) => row.action === event).length, 1);
    }
    assert.equal(JSON.stringify(audit).includes(key), false);
    assert.doesNotMatch(JSON.stringify(audit), /example\.invalid|Synthetic Owner/u);
    await assert.rejects(lifecycle.resume(id, 2, call), conflict);
  };
  try {
    const first = await seed();
    await begin(first); // worker stopped before CREATE
    const { id, key, choices } = first;
    const page = await operations.accessRequests(
      { open: true, cursorTime: null, cursorId: null },
      operator,
      "open",
    );
    assert.equal(page.items.find((item) => item.id === id).state, "APPROVING");
    assert.doesNotMatch(JSON.stringify(page), /decision_key|decision_sha256|approval_spec|approval_actor/u);
    assert.equal(JSON.stringify(page).includes(key), false);
    assert.equal(JSON.stringify(await operations.accessRequest(id, operator, "detail")).includes(key), false);
    await assert.rejects(
      app.query("SELECT app.operator_resume_access_request_approval($1,2,$2,'denied')", [id, actor]),
      (e) => e.code === "42501",
    );
    const other = { ...call, operator: { subject: "different-operator" } };
    await assert.rejects(lifecycle.resume(id, 2, other), forbidden);
    await assert.rejects(
      lifecycle.approve(id, { ...choices, expectedVersion: 1 }, { ...other, idempotencyKey: key }),
      forbidden,
    );
    await assert.rejects(lifecycle.resume(id, 1, call), conflict);
    await assert.rejects(operations.deleteAccessRequest(id, operator, "delete"), conflict);
    await assert.rejects(lifecycle.decline(id, 2, { ...call, idempotencyKey: randomUUID() }), conflict);
    await assert.rejects(begin({ ...first, key: randomUUID() }), conflict);
    assert.equal(issued, 0);
    process.env.WORKSPACE_REGIONS = "new-default,original";
    const concurrent = await Promise.allSettled([
      lifecycle.resume(id, 2, call),
      lifecycle.resume(id, 2, call),
    ]);
    const accepted = concurrent.filter((r) => r.status === "fulfilled").map((r) => r.value);
    assert.ok(accepted.length >= 1);
    for (const result of concurrent) {
      if (result.status === "rejected") assert.ok(conflict(result.reason));
      else assert.equal(result.value.tenant_id, accepted[0].tenant_id);
    }
    await verifyLinked(first, accepted[0].tenant_id);

    const stale = await seed();
    await begin(stale);
    await operations.resetAccessRequestApproval(stale.id, 2, stale.key, operator, "reset");
    await lifecycle.decline(stale.id, 3, { ...call, idempotencyKey: randomUUID() });
    await assert.rejects(
      provisioning.create(
        {
          tenant: { name: "Synthetic", slug: stale.choices.slug, retentionDays: 123 },
          owner: { email: `${stale.id}@example.invalid`, displayName: "Synthetic Owner" },
          deployment: stale.choices.deployment,
        },
        { ...call, idempotencyKey: stale.key, approval: { id: stale.id, version: 2 } },
      ),
      conflict,
    );
    assert.equal(
      (await admin.query("SELECT 1 FROM public.tenants WHERE slug=$1", [stale.choices.slug])).rowCount,
      0,
    );

    const oldBegin = ({ id, key, choices }, requestId = id) => platform.jsonFunction(
      "SELECT app.operator_begin_access_request_approval($1,1,$2,$3,$4,'legacy') AS result",
      [requestId, key, requestHash({ action: "APPROVE", requestId, ...choices }), actor],
    );
    const oldCreate = ({ id, key, choices }) => provisioning.create({
      tenant: { name: "Synthetic Workspace", slug: choices.slug, retentionDays: choices.retentionDays },
      owner: { email: `${id}@example.invalid`, displayName: "Synthetic Owner" },
      deployment: choices.deployment,
    }, { ...call, idempotencyKey: key });
    const legacy = await seed();
    await oldBegin(legacy);
    assert.deepEqual(await lifecycle.resume(legacy.id, 2, call), {
      id: legacy.id,
      state: "PENDING",
      version: 3,
    });

    await assert.rejects(oldCreate(legacy), conflict);
    await assert.rejects(operations.beginAccessRequestApproval(
      legacy.id, 3, legacy.key, legacy.hash, operator, "reused", legacy.choices,
    ), conflict);
    await operations.deleteAccessRequest(legacy.id, operator, "delete");
    await assert.rejects(oldCreate(legacy), conflict);
    assert.equal((await admin.query("SELECT 1 FROM public.tenants WHERE slug=$1", [legacy.choices.slug])).rowCount, 0);

    const reused = await seed();
    await oldCreate(reused);
    await oldBegin({ ...reused, choices: { ...reused.choices, slug: "different-workspace" } });
    await assert.rejects(lifecycle.resume(reused.id, 2, call), conflict);
    assert.deepEqual((await admin.query(
      "SELECT state,tenant_id FROM public.access_requests WHERE id=$1", [reused.id],
    )).rows, [{ state: "APPROVING", tenant_id: null }]);

    for (const spelling of ["current", "lower", "upper", "mixed"]) {
      const item = await seed();
      const urlId = spelling === "upper" ? item.id.toUpperCase()
        : spelling === "mixed" ? `A${item.id.slice(1)}` : item.id;
      if (spelling !== "current") {
        await oldBegin(item, urlId);
        await oldCreate(item);
      } else {
        const interrupted = Object.create(operations);
        interrupted.completeAccessRequestApproval = async () => {
          throw new Error("link interrupted");
        };
        await assert.rejects(
          new AccessRequestLifecycleService(interrupted, provisioning).approve(
            item.id,
            { ...item.choices, expectedVersion: 1 },
            { ...call, idempotencyKey: item.key },
          ),
          /link interrupted/u,
        );
      }
      const tenant = (
        await admin.query(
          "SELECT tenant_id FROM public.provisioning_operator_requests WHERE idempotency_key=$1",
          [item.key],
        )
      ).rows[0].tenant_id;
      await admin.query("UPDATE public.access_requests SET received_at=now()-interval '366 days' WHERE id=$1", [item.id]);
      await operations.accessRequests({ open: true, cursorTime: null, cursorId: null }, operator, "reload");
      assert.equal((await admin.query("SELECT state FROM public.access_requests WHERE id=$1", [item.id])).rows[0]?.state, "APPROVING");
      await assert.rejects(
        operations.resetAccessRequestApproval(item.id, 2, item.key, operator, "reset"),
        conflict,
      );
      await assert.rejects(lifecycle.resume(item.id, 2, other), forbidden);
      if (urlId !== item.id) await assert.rejects(lifecycle.resume(item.id, 2, call), conflict);
      if (spelling === "mixed") {
        const mismatched = Object.create(operations);
        mismatched.accessRequest = async (...args) => ({
          ...await operations.accessRequest(...args), email: "another@example.invalid",
        });
        await assert.rejects(new AccessRequestLifecycleService(mismatched, provisioning).resume(urlId, 2, call), conflict);
      }
      process.env.WORKSPACE_REGIONS = "different";
      const before = issued;
      const result = await lifecycle.resume(urlId, 2, call);
      assert.equal(result.tenant_id, tenant);
      assert.equal(issued, before);
      assert.equal(JSON.stringify(result).includes(item.key), false);
      await verifyLinked(item, tenant);
      await app.query("SELECT app.purge_access_requests()");
      assert.equal((await admin.query("SELECT 1 FROM public.access_requests WHERE id=$1", [item.id])).rowCount, 0);
      process.env.WORKSPACE_REGIONS = "original";
    }
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await Promise.all([repository.onModuleDestroy(), platform.onModuleDestroy()]);
  }
}
