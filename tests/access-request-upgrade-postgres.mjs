import assert from "node:assert/strict";

const preparation = "20270101030953_prepare_access_request_states.sql";
const stateViolation = {
  code: "23514",
  constraint: "access_requests_state_check",
};

export async function verifyAccessRequestUpgrade(admin, lifecycleSql, upgrade) {
  const ledger = async () =>
    (
      await admin.query(`SELECT name, checksum_sha256, applied_at::text
                        FROM public.wasalx_schema_migrations ORDER BY name`)
    ).rows;
  const prefix = await ledger();
  assert.equal(prefix.at(-1).name, "0295_platform_audit_query_filters.sql");

  const { rows: seeded } = await admin.query(`
    INSERT INTO public.access_requests
      (full_name, email, organization, team_size, message, locale, state, version, received_at, closed_at)
    VALUES
      ('First', 'first@example.invalid', 'Alpha', '1-5', NULL, 'ar', DEFAULT, 1, '2026-01-01 00:00:00+00', NULL),
      ('Next', 'next@example.invalid', 'Beta', '6-20', 'Queue', 'en', 'NEW', 2, '2026-01-02 00:00:00+00', NULL),
      ('Open', 'open@example.invalid', 'Gamma', '21-50', NULL, 'en', 'CONTACTED', 3, '2026-01-03 00:00:00+00', NULL),
      ('Yes', 'yes@example.invalid', 'Delta', '51+', 'Done', 'ar', 'ACCEPTED', 4, '2026-01-04 00:00:00+00', '2026-01-05 00:00:00+00'),
      ('No', 'no@example.invalid', 'Omega', '1-5', NULL, 'en', 'DECLINED', 5, '2026-01-05 00:00:00+00', '2026-01-06 00:00:00+00')
    RETURNING id`);
  const ids = seeded.map(({ id }) => id);
  const snapshot = async () =>
    (
      await admin.query(
        `SELECT id, full_name, email, organization, team_size, message, locale,
                              state, version, received_at::text, closed_at::text
                         FROM public.access_requests WHERE id = ANY($1) ORDER BY version`,
        [ids],
      )
    ).rows;
  const before = await snapshot();
  assert.deepEqual(
    before.map((row) => row.state),
    ["NEW", "NEW", "CONTACTED", "ACCEPTED", "DECLINED"],
  );

  // The original check rejects a direct update. Unmodified 0296 also fails before its UPDATE.
  const prematureUpdate = () =>
    admin.query(
      "UPDATE public.access_requests SET state = 'PENDING' WHERE id = ANY($1) AND state = 'NEW'",
      [ids],
    );
  await assert.rejects(prematureUpdate, stateViolation);
  await admin.query("BEGIN");
  try {
    await assert.rejects(admin.query(lifecycleSql), stateViolation);
  } finally {
    await admin.query("ROLLBACK");
  }

  // Force a failure later in 0296. Neither the conversion nor its receipt may commit alone.
  await admin.query(
    "CREATE INDEX access_requests_tenant_unique ON public.access_requests (id)",
  );
  try {
    await assert.rejects(upgrade, { code: "42P07" });
  } finally {
    await admin.query("DROP INDEX public.access_requests_tenant_unique");
  }
  assert.deepEqual(await ledger(), prefix);
  assert.deepEqual(await snapshot(), before);
  await assert.rejects(prematureUpdate, stateViolation);

  await upgrade();
  const expected = before.map((row) =>
    row.state === "NEW" ? { ...row, state: "PENDING" } : row,
  );
  assert.deepEqual(await snapshot(), expected);
  assert.deepEqual(
    (
      await admin.query(`SELECT convalidated FROM pg_constraint
      WHERE conrelid = 'public.access_requests'::regclass AND conname = 'access_requests_state_check'`)
    ).rows,
    [{ convalidated: true }],
  );
  await assert.rejects(
    admin.query(
      "UPDATE public.access_requests SET state = 'NEW' WHERE id = ANY($1) AND state = 'PENDING'",
      [ids],
    ),
    stateViolation,
  );
  const {
    rows: [fresh],
  } = await admin.query(`
    INSERT INTO public.access_requests (full_name, email, organization, team_size, locale)
    VALUES ('Fresh', 'fresh@example.invalid', 'Sample', '1-5', 'en') RETURNING id, state`);
  assert.equal(fresh.state, "PENDING");

  // Recreate the previous release's ledger on this disposable CI database.
  const complete = await ledger();
  assert.deepEqual(complete.slice(0, prefix.length), prefix);
  assert.equal(
    complete.find((row) => row.name === preparation).applied_at,
    complete.find((row) => row.name === "0296_tenant_lifecycle_closure.sql")
      .applied_at,
  );
  assert.equal(
    (
      await admin.query(
        "DELETE FROM public.wasalx_schema_migrations WHERE name = $1",
        [preparation],
      )
    ).rowCount,
    1,
  );
  await upgrade();
  const previous = (rows) => rows.filter((row) => row.name !== preparation);
  assert.deepEqual(previous(await ledger()), previous(complete));
  assert.deepEqual(await snapshot(), expected);
  await admin.query("DELETE FROM public.access_requests WHERE id = ANY($1)", [
    [...ids, fresh.id],
  ]);
}
