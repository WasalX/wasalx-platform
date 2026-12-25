import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

const submit = "SELECT app.submit_access_request($1,$2,$3,$4,$5,$6)";
const list =
  "SELECT app.operator_list_access_requests($1,$2,$3,$4,$5) AS result";
const setState =
  "SELECT app.operator_set_access_request_state($1,$2,$3,$4,$5) AS result";
const remove = "SELECT app.operator_delete_access_request($1,$2,$3) AS result";

// Synthetic people only. Covers who may reach the queue, one open request per address, paging, review and retention.
export async function verifyAccessRequests(adminUrl, appUrl, platformUrl) {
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
      operator.query(setState, [first.id, 1, "ACCEPTED", actor, "r3"]),
      (error) => error.code === "40001",
    );
    await operator.query(setState, [first.id, 2, "ACCEPTED", actor, "r4"]);
    await assert.rejects(
      operator.query(setState, [first.id, 3, "DECLINED", actor, "r5"]),
      (error) => error.code === "40001",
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
      [[first.id, "ACCEPTED"]],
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
      [count("access_request.state_changed"), count("access_request.deleted")],
      [2, 1],
    );
    assert.ok(count("access_request.list_viewed") >= 3);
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
  } finally {
    await admin
      .query("DELETE FROM public.access_requests")
      .catch(() => undefined);
    await Promise.all([admin.end(), app.end(), operator.end()]);
  }
}
