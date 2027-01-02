import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { customHttpPresets } from "../services/connector-worker/dist/packages/connectors/src/custom-http/index.js";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { privacyOperation } from "./sms-suppression-postgres.mjs";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const table = "custom_http_definition_revisions";

const reference = (tenant, connection) =>
  `secret://${tenant}/connections/${connection}/custom_http/${randomUUID()}`;

function configuration(tenant, connection) {
  const definition = structuredClone(customHttpPresets.unifonicSms);
  definition.auth.token = reference(tenant, connection);
  Object.assign(definition.inbound, {
    signatureHeader: "X-Signature",
    timestampHeader: "X-Timestamp",
    hmacAlgorithm: "SHA256",
  });
  return {
    schemaVersion: 1,
    definition,
    webhookSecretRef: reference(tenant, connection),
  };
}

function oauthConfiguration(tenant, connection) {
  const config = configuration(tenant, connection);
  config.definition.auth = {
    scheme: "OAUTH2_CLIENT_CREDENTIALS",
    clientId: reference(tenant, connection),
    clientSecret: reference(tenant, connection),
    tokenUrl: "https://example.invalid/token",
  };
  return config;
}

async function verifyCredentialFields(tenant, line, append) {
  const unsafe = { code: "23514", message: "unsafe custom HTTP definition" };
  const literal = "synthetic-inline";
  for (const key of [
    "sig",
    "Ｘ-ＡＰＩ＿Ｋｅｙ",
    "X-APİ-Key",
    "client.Secret",
    "tokenValue",
    "Access-ID",
    "x-signature-v2",
    "private_key",
    "accessKeyId",
    "authorization",
    "credentials",
    "Password",
    "passwd",
    "auth",
    "pwd",
    "key",
  ]) {
    const config = configuration(tenant, line);
    config.definition.outbound.body = { nested: [{ [key]: literal }] };
    await assert.rejects(append(1, line, config), unsafe, key);
  }
  for (const query of [
    "?sig=synthetic-inline",
    "?page=1&%73%69%67=synthetic-inline",
    "?page=1&access%2Did=synthetic-inline",
    `?${encodeURIComponent("Ｘ-ＡＰＩ＿Ｋｅｙ")}=${literal}`,
    "?X+Token+Value=synthetic-inline",
    "?pwd",
  ]) {
    const outbound = configuration(tenant, line);
    outbound.definition.outbound.url += query;
    await assert.rejects(append(1, line, outbound), unsafe, query);
    const oauth = oauthConfiguration(tenant, line);
    oauth.definition.auth.tokenUrl += query;
    await assert.rejects(append(1, line, oauth), unsafe, query);
  }
  for (const direction of ["inbound", "outbound"]) {
    const config = configuration(tenant, line);
    config.definition.mappings[direction][0].default = [{ sig: literal }];
    await assert.rejects(append(1, line, config), unsafe, direction);
  }
  for (const target of ["/wrapped/s~1ig", "/API~0Key/value", "/ＳＩＧ"]) {
    const config = configuration(tenant, line);
    Object.assign(config.definition.mappings.outbound[0], {
      target,
      default: literal,
    });
    await assert.rejects(append(1, line, config), unsafe, target);
  }
  const header = configuration(tenant, line);
  header.definition.outbound.headers["X-Access-ID"] = literal;
  await assert.rejects(append(1, line, header), unsafe);
  const invalid = configuration(tenant, line);
  invalid.definition.outbound.url += "?%FF=value";
  await assert.rejects(append(1, line, invalid), {
    code: "23514",
    message: "invalid custom HTTP query encoding",
  });
}

async function verifyCleanup(admin, db, owner, connection, kind) {
  const { tenantId, userId } = owner;
  const job = randomUUID();
  const hold = randomUUID();
  const remove = () =>
    db.rows(
      tenantId,
      "DELETE FROM messaging_connections WHERE id=$1 RETURNING id",
      [connection],
    );
  const remaining = () =>
    db.rows(
      tenantId,
      `SELECT id FROM ${table} WHERE connection_id=$1 ORDER BY revision_no`,
      [connection],
    );
  const before = await remaining();
  assert.ok(before.length > 0);
  await assert.rejects(remove, { code: "42501" });
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
        VALUES ($1,$2::uuid,'TENANT',$2::text,$3,'Synthetic hold',$4)`,
      [hold, tenantId, sha256(`TENANT\0${tenantId}`), userId],
    );
    await admin.query(
      `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,
         idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token,
         unmatched_diagnostic_hours_snapshot)
       VALUES ($1::uuid,$2::uuid,$3,'TENANT',$2::text,$4,$1::text,'RUNNING','DISCOVER',1,
         gen_random_uuid(),clock_timestamp()+interval '10 minutes',1,$5)`,
      [
        job,
        tenantId,
        kind,
        kind === "DELETE" ? "DELETE_TICKETS" : "RETENTION_DELETE",
        kind === "DELETE" ? null : 24,
      ],
    );
    await admin.query(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
       VALUES ($1,$2,'MESSAGING_CONNECTION',$3,$4)`,
      [tenantId, job, connection, sha256(connection)],
    );
    await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      job,
    ]);
  });
  await assert.rejects(remove, { code: "55000" });
  assert.deepEqual(await remaining(), before);
  await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
      [hold, userId],
    ),
  );
  // Even an admitted parent target never permits a standalone revision delete.
  await assert.rejects(
    withFixtureTenant(admin, tenantId, () =>
      admin.query(`DELETE FROM ${table} WHERE connection_id=$1`, [connection]),
    ),
    { code: "42501" },
  );
  assert.deepEqual(await remove(), [{ id: connection }]);
  assert.deepEqual(await remaining(), []);
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "UPDATE privacy_job_targets SET state='COMPLETE',completed_at=now() WHERE job_id=$1",
      [job],
    );
    await admin.query(
      `UPDATE privacy_jobs SET state='SUCCEEDED',stage='DONE',completed_at=now(),
      lease_id=NULL,lease_expires_at=NULL WHERE id=$1`,
      [job],
    );
  });
}

export async function verifyCustomHttpDefinitions({
  admin,
  db,
  workerConfig,
  owner,
  other,
  stage,
  claim,
  custom,
  nonCustom,
  peer,
}) {
  const { tenantId, userId } = owner;
  const line = custom.connectionId;
  const request = randomUUID();
  const rows = (sql, args = []) => db.rows(tenantId, sql, args);
  const write = (sql, args, actor = userId) =>
    db.withTenant(tenantId, async (client) => {
      await client.query(
        "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
        [actor, request],
      );
      return (await client.query(sql, args)).rows;
    });
  const insert = `INSERT INTO ${table}(tenant_id,connection_id,revision_no,configuration,created_by)
    VALUES ($1,$2,$3,$4,$5) RETURNING id,connection_id,revision_no,created_by,created_at,published_at`;
  const append = (
    no,
    connection = line,
    config = configuration(tenantId, connection),
    actor = userId,
  ) => write(insert, [tenantId, connection, no, config, actor], actor);
  const update = (id, set) =>
    write(`UPDATE ${table} SET ${set} WHERE id=$1 RETURNING id,published_at`, [
      id,
    ]);
  const publish = (id) => update(id, "published_at=clock_timestamp()");
  const parent = (id) =>
    rows(
      `SELECT c.*,
        (SELECT jsonb_agg(r) FROM messaging_connection_revisions r WHERE connection_id=c.id) AS revisions,
        (SELECT jsonb_agg(w) FROM messaging_webhook_routes w WHERE connection_id=c.id) AS routes
       FROM messaging_connections c WHERE c.id=$1`,
      [id],
    );
  const before = await parent(line);
  assert.equal(before[0].version, "2");
  assert.equal(before[0].secret_reference, null);
  assert.equal(before[0].revisions, null);
  assert.equal(before[0].routes, null);
  assert.match(before[0].provisioning_binding_sha256, /^[a-f0-9]{64}$/u);
  await assert.rejects(append(1, nonCustom.connectionId), { code: "23514" });
  await assert.rejects(append(1, randomUUID()), { code: "23514" });
  await assert.rejects(append(1, line, undefined, other.userId), {
    code: "23503",
  });
  await assert.rejects(append(1, line, undefined, null), { code: "23514" });

  const legacy = await withFixtureTenant(admin, tenantId, async () => {
    const id = randomUUID();
    await admin.query(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
       VALUES ($1,$2,'Legacy','WAHA','GOWS','WORKING','secret://synthetic')`,
      [id, tenantId],
    );
    return (
      await admin.query(
        `INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,name,legacy_connection_id,secret_reference)
        SELECT tenant_id,channel_type_id,provider_adapter_id,'Legacy',$2,'secret://synthetic'
          FROM messaging_connections WHERE id=$1 RETURNING id`,
        [line, id],
      )
    ).rows[0].id;
  });
  await assert.rejects(append(1, legacy), { code: "23514" });
  const [mismatch] = await rows(
    `INSERT INTO messaging_connections(tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
     SELECT c.tenant_id,c.channel_type_id,a.id,'Mismatched channel','secret://synthetic'
     FROM messaging_connections c JOIN messaging_provider_adapters a
       ON a.tenant_id=c.tenant_id AND a.channel_type_id<>c.channel_type_id AND a.provider_key='custom_http'
     WHERE c.id=$1 RETURNING id`,
    [line],
  );
  await assert.rejects(append(1, mismatch.id), { code: "23514" });

  for (const alter of [
    (c) => delete c.schemaVersion,
    (c) => (c.schemaVersion = 2),
    (c) => (c.example = {}),
    (c) => (c.definition.channelKind = "CHAT"),
    (c) => (c.definition.auth.token = "synthetic-inline"),
    (c) => (c.definition.auth.key = c.webhookSecretRef),
    (c) => (c.webhookSecretRef = c.definition.auth.token),
    (c) => (c.webhookSecretRef = "synthetic-inline"),
    (c) =>
      (c.webhookSecretRef = configuration(
        other.tenantId,
        line,
      ).webhookSecretRef),
    (c) =>
      (c.webhookSecretRef = configuration(
        tenantId,
        randomUUID(),
      ).webhookSecretRef),
    (c) =>
      (c.definition.outbound.headers.Authorization = "Bearer synthetic-inline"),
    (c) =>
      (c.definition.outbound.body = {
        nested: [{ api_key: "synthetic-inline" }],
      }),
    (c) =>
      (c.definition.outbound.url =
        "https://example.invalid/?access_token=synthetic-inline"),
    (c) => {
      c.definition.auth = {
        scheme: "API_KEY_HEADER",
        header: "X-Custom",
        key: c.definition.auth.token,
      };
      c.definition.outbound.headers["x-custom"] = "synthetic-inline";
    },
    (c) => (c.definition.inbound.samplePayload = { text: "synthetic sample" }),
    (c) => (c.definition.outbound.body = { text: "x".repeat(65536) }),
  ]) {
    const config = configuration(tenantId, line);
    alter(config);
    await assert.rejects(append(1, line, config), { code: "23514" });
  }
  await verifyCredentialFields(tenantId, line, append);
  await assert.rejects(append(2), { code: "40001" });
  const config = configuration(tenantId, line);
  config.definition.outbound.url += "?monkey=example";
  config.definition.outbound.headers["Idempotency-Key"] = "{{/messageId}}";
  config.definition.outbound.body = { nested: [{ monkey: "example" }] };
  Object.assign(config.definition.mappings.outbound[0], {
    target: "/wrapped/mon~1key",
    default: { messageId: "example" },
  });
  const attempts = await Promise.allSettled([
    append(1, line, config),
    append(1, line, config),
  ]);
  assert.equal(attempts.filter((row) => row.status === "fulfilled").length, 1);
  assert.equal(
    attempts.find((row) => row.status === "rejected").reason.code,
    "40001",
  );
  const [first] = attempts.find((row) => row.status === "fulfilled").value;
  assert.equal(first.published_at, null);
  assert.equal(first.created_by, userId);
  assert.deepEqual(
    await db.rows(other.tenantId, `SELECT * FROM ${table} WHERE id=$1`, [
      first.id,
    ]),
    [],
  );
  assert.deepEqual(
    await db.rows(
      other.tenantId,
      `UPDATE ${table} SET published_at=now() WHERE id=$1 RETURNING id`,
      [first.id],
    ),
    [],
  );
  await assert.rejects(
    db.rows(other.tenantId, insert, [
      other.tenantId,
      line,
      1,
      configuration(other.tenantId, line),
      other.userId,
    ]),
    { code: "23514" },
  );
  await assert.rejects(rows(`DELETE FROM ${table} WHERE id=$1`, [first.id]), {
    code: "42501",
  });
  for (const assignment of [
    "id=gen_random_uuid()",
    "configuration='{}'",
    "created_by=NULL",
    "revision_no=2",
    "connection_id=gen_random_uuid()",
    "created_at=now()",
  ]) {
    await assert.rejects(update(first.id, assignment), { code: "42501" });
  }
  await assert.rejects(update(first.id, "published_at='-infinity'"), {
    code: "23514",
  });
  const [publication] = await publish(first.id);
  assert.ok(publication.published_at instanceof Date);
  await assert.rejects(publish(first.id), { code: "23514" });
  await assert.rejects(update(first.id, "published_at=NULL"), {
    code: "23514",
  });
  const oauth = oauthConfiguration(tenantId, line);
  oauth.definition.auth.tokenUrl +=
    "?%6Donkey=example&author=sig&signal=key&name%26sig=value";
  const [stale] = await append(2, line, oauth);
  const [latest] = await append(3);
  await assert.rejects(publish(stale.id), { code: "40001" });
  const [lastPublication] = await publish(latest.id);
  assert.deepEqual(
    await rows(
      `SELECT id,configuration FROM ${table}
    WHERE tenant_id=$1 AND connection_id=$2 AND revision_no<$3 ORDER BY revision_no DESC LIMIT 1`,
      [tenantId, line, 2],
    ),
    [{ id: first.id, configuration: config }],
  );
  assert.deepEqual(await parent(line), before);

  const pool = new Pool(workerConfig);
  try {
    const worker = await pool.connect();
    try {
      await assert.rejects(
        withFixtureTenant(worker, tenantId, () =>
          worker.query(`SELECT configuration FROM ${table} WHERE id=$1`, [
            first.id,
          ]),
        ),
        {
          code: "42501",
        },
      );
    } finally {
      worker.release();
    }
    const privacy = new PrivacyRepository(pool);
    const exported = (tenant, participant) =>
      privacyOperation(
        admin,
        privacy,
        tenant,
        "EXPORT",
        participant,
        "customHttpDefinitionRevisions",
      );
    assert.deepEqual(await exported(tenantId), [
      { ...first, ...publication },
      stale,
      { ...latest, ...lastPublication },
    ]);
    assert.equal(await exported(tenantId, "+12025550124"), undefined);
    assert.equal(await exported(other.tenantId), undefined);
  } finally {
    await pool.end();
  }
  await verifyCleanup(admin, db, owner, line, "DELETE");
  const audit = await rows(
    `SELECT action,previous_value,new_value,actor_id,request_id FROM audit_events
      WHERE target_type=$1 AND target_id=$2 ORDER BY chain_seq`,
    [table, first.id],
  );
  assert.deepEqual(
    audit.map((row) => row.action),
    ["messaging.insert", "messaging.update", "messaging.delete"],
  );
  for (const [i, event] of audit.entries()) {
    const expected = { table, operation: ["INSERT", "UPDATE", "DELETE"][i] };
    assert.deepEqual(event.previous_value, i === 0 ? null : expected);
    assert.deepEqual(event.new_value, i === 2 ? null : expected);
    if (i < 2) {
      assert.equal(event.actor_id, userId);
      assert.equal(event.request_id, request);
    }
  }
  const sms = { channelType: "SMS" };
  const staged = await stage(owner, "custom_http", sms);
  const [draft] = await append(1, staged.connectionId);
  await publish(draft.id);
  assert.equal((await claim(owner, staged, sms)).version, 2);
  await verifyCleanup(admin, db, owner, staged.connectionId, "RETENTION_SWEEP");

  // A new published definition must also leave an existing live route untouched.
  const { connectionId: live } = await stage(owner, "custom_http", sms);
  const [revision] = await rows(
    `INSERT INTO messaging_connection_revisions
    (tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
    VALUES ($1,$2,1,'ACTIVE',now(),'{}') RETURNING id`,
    [tenantId, live],
  );
  await rows(
    `UPDATE messaging_connections SET state='WORKING',version=version+1,
      secret_reference='secret://synthetic/live',active_revision_id=$2 WHERE id=$1`,
    [live, revision.id],
  );
  await rows(
    `INSERT INTO messaging_webhook_routes(tenant_id,connection_id,route_token_hash,provider_path)
    VALUES ($1,$2,$3,'custom_http')`,
    [tenantId, live, sha256(randomUUID())],
  );
  const active = await parent(live);
  const [next] = await append(1, live, undefined, peer.userId);
  await publish(next.id);
  await withFixtureTenant(admin, tenantId, () =>
    admin.query(
      "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
      [tenantId, peer.userId],
    ),
  );
  assert.deepEqual(
    await rows(
      `SELECT created_by,published_at IS NOT NULL AS published FROM ${table} WHERE id=$1`,
      [next.id],
    ),
    [{ created_by: null, published: true }],
  );
  assert.deepEqual(await parent(live), active);
  return {
    concurrentClaims: true,
    independentPublication: true,
    tenantExport: true,
    heldCleanup: true,
  };
}
