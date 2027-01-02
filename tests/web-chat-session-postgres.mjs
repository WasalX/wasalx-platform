import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { createWebChatSessionStore } from "../services/control-api/dist/web-chat-session-store.js";
import { exportRows } from "../services/connector-worker/dist/services/connector-worker/src/privacy-export-parts.js";
import {
  exportWebChatSessions,
  finalizeWebChatSessions,
} from "../services/connector-worker/dist/services/connector-worker/src/web-chat-session-privacy.js";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const origin = "https://chat.example.invalid";
const secondOrigin = "https://another.example.invalid";

async function fixture(admin) {
  const tenantId = randomUUID(),
    connectionId = randomUUID(),
    revisionId = randomUUID();
  const channel = randomUUID(),
    adapter = randomUUID();
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic chat',$2,'ACTIVE')",
    [tenantId, "chat-" + tenantId],
  );
  await admin.query(
    "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'WEB_CHAT','Chat')",
    [channel, tenantId],
  );
  await admin.query(
    `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
     VALUES ($1,$2,$3,'web-chat','Chat','{}')`,
    [adapter, tenantId, channel],
  );
  await admin.query(
    `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
     VALUES ($1,$2,$3,$4,'Chat','secret://synthetic/web-chat')`,
    [connectionId, tenantId, channel, adapter],
  );
  await admin.query(
    `INSERT INTO messaging_connection_revisions
       (id,tenant_id,connection_id,revision_no,configuration,capability_snapshot,state,activated_at)
     VALUES ($1,$2,$3,1,$4,'{}','ACTIVE',now())`,
    [
      revisionId,
      tenantId,
      connectionId,
      { allowedOrigins: [origin, secondOrigin], allowAnonymous: true },
    ],
  );
  await admin.query(
    "UPDATE messaging_connections SET state='WORKING',active_revision_id=$2,version=version+1 WHERE id=$1",
    [connectionId, revisionId],
  );
  return {
    tenantId,
    connectionId,
    revisionId,
    requestId: randomUUID(),
    traceId: randomUUID(),
  };
}

export async function verifyWebChatSessions(adminUrl, appUrl, workerConfig) {
  const admin = new Client({ connectionString: adminUrl });
  const worker = new Client(workerConfig);
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  const db = new DatabaseService(),
    replica = new DatabaseService();
  if (previous === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previous;
  await Promise.all([admin.connect(), worker.connect()]);
  try {
    const binding = await fixture(admin),
      other = await fixture(admin);
    const { tenantId, connectionId } = binding;
    const store = createWebChatSessionStore(db, binding);
    const second = createWebChatSessionStore(replica, {
      ...binding,
      requestId: randomUUID(),
    });
    const key = { tenantId, connectionId, origin, tokenHash: hash("first") };
    const issuedAt = (
      await admin.query(
        "SELECT floor(extract(epoch FROM clock_timestamp()))::int AS epoch",
      )
    ).rows[0].epoch;
    const session = {
      ...key,
      issuedAt,
      expiresAt: issuedAt + 600,
      visitorAddress: "verified:" + hash("visitor"),
    };
    const claim = { nonceHash: hash("proof"), expiresAt: issuedAt + 240 };
    const tokens = [key.tokenHash, hash("second")];
    // Distinct requests still race for one proof.
    const contenders = [store, second];
    const outcomes = await Promise.all(
      contenders.map((instance, index) =>
        instance.createSession({ ...session, tokenHash: tokens[index] }, claim),
      ),
    );
    assert.deepEqual([...outcomes].sort(), [false, true]);
    const winner = { ...key, tokenHash: tokens[outcomes.indexOf(true)] };
    const loser = { ...key, tokenHash: tokens[outcomes.indexOf(false)] };
    assert.deepEqual(await second.findSession(winner), {
      ...session,
      ...winner,
    });
    assert.equal(await store.findSession(loser), null);
    assert.equal(
      await second.findSession({ ...winner, origin: secondOrigin }),
      null,
    );
    assert.equal(
      await second.revokeSession({ ...winner, origin: secondOrigin }),
      false,
    );
    assert.equal(
      await createWebChatSessionStore(db, {
        ...binding,
        revisionId: other.revisionId,
      }).findSession(winner),
      null,
    );
    const cross = createWebChatSessionStore(db, {
      ...binding,
      tenantId: other.tenantId,
    });
    assert.equal(
      await cross.findSession({ ...winner, tenantId: other.tenantId }),
      null,
    );
    assert.equal(
      await cross.createSession(
        { ...session, tenantId: other.tenantId },
        claim,
      ),
      false,
    );
    assert.equal(
      await db.withTenant(
        other.tenantId,
        async (client) =>
          (
            await client.query(
              "SELECT id FROM web_chat_sessions WHERE tenant_id=$1",
              [tenantId],
            )
          ).rowCount,
      ),
      0,
    );
    await assert.rejects(
      db.withTenant(other.tenantId, (client) =>
        client.query(
          "INSERT INTO web_chat_session_requests(tenant_id,revision_id,request_hash) VALUES ($1,$2,$3)",
          [tenantId, binding.revisionId, hash("foreign")],
        ),
      ),
      { code: "42501" },
    );
    const otherStore = createWebChatSessionStore(db, {
      ...other,
      requestId: binding.requestId,
    });
    const otherKey = {
      ...winner,
      tenantId: other.tenantId,
      connectionId: other.connectionId,
    };
    assert.equal(
      await otherStore.createSession({ ...session, ...otherKey }, claim),
      true,
    );

    // A new proof cannot replay the creation ID. A token collision on a
    // separate request rolls back both its request and its proof claim.
    const fresh = { ...claim, nonceHash: hash("another proof") };
    const duplicate = contenders[outcomes.indexOf(true)];
    const separate = contenders[outcomes.indexOf(false)];
    assert.equal(
      await duplicate.createSession({ ...session, ...loser }, fresh),
      false,
    );
    assert.equal(
      await separate.createSession({ ...session, ...winner }, fresh),
      false,
    );
    assert.equal(
      await separate.createSession({ ...session, ...loser }, fresh),
      true,
    );
    assert.equal(await store.revokeSession(winner), true);
    assert.equal(await second.findSession(winner), null);
    assert.equal(
      await duplicate.createSession(
        { ...session, tokenHash: hash("after revocation") },
        { ...claim, nonceHash: hash("new nonce") },
      ),
      false,
    );
    await assert.rejects(
      db.withTenant(tenantId, (client) =>
        client.query(
          "UPDATE web_chat_sessions SET revoked_at=NULL WHERE token_hash=$1",
          [winner.tokenHash],
        ),
      ),
      { code: "42501" },
    );
    const next = { ...session, tokenHash: hash("third"), origin: secondOrigin };
    assert.equal(await second.createSession(next, claim), false);
    const expired = {
      ...next,
      issuedAt: issuedAt - 600,
      expiresAt: issuedAt - 1,
    };
    assert.equal(
      await store.createSession(expired, {
        nonceHash: hash("old"),
        expiresAt: issuedAt - 500,
      }),
      false,
    );
    assert.equal(
      await store.createSession(
        { ...next, issuedAt: issuedAt - 50 },
        { nonceHash: hash("expired"), expiresAt: issuedAt - 1 },
      ),
      false,
    );
    assert.equal(
      await store.createSession(
        { ...next, expiresAt: issuedAt + 1801 },
        { ...claim, nonceHash: hash("bad ttl") },
      ),
      false,
    );
    // Different replicas generate different credentials for the same anonymous start.
    const anonBinding = { ...binding, requestId: randomUUID() };
    const attempts = ["first anonymous", "second anonymous"].map((label) => ({
      ...session,
      tokenHash: hash(label),
      visitorAddress: "anonymous:" + hash("visitor " + label),
    }));
    const results = await Promise.all(
      [db, replica].map((database, index) =>
        createWebChatSessionStore(database, {
          ...anonBinding,
          traceId: randomUUID(),
        }).createSession(attempts[index]),
      ),
    );
    assert.deepEqual([...results].sort(), [false, true]);
    const anon = attempts[results.indexOf(true)];
    const anonKey = { ...key, tokenHash: anon.tokenHash };
    const rejected = attempts[results.indexOf(false)];
    assert.equal(
      await second.findSession({ ...key, tokenHash: rejected.tokenHash }),
      null,
    );
    assert.equal(await second.findSession(anonKey), anon);
    const receiptCount = async () =>
      (
        await admin.query(
          "SELECT 1 FROM web_chat_session_requests WHERE tenant_id=$1",
          [tenantId],
        )
      ).rowCount;
    assert.equal(await receiptCount(), 3);
    await assert.rejects(
      db.withTenant(tenantId, (client) =>
        client.query("DELETE FROM web_chat_session_requests"),
      ),
      { code: "42501" },
    );
    const audit = (
      await admin.query(
        "SELECT * FROM audit_events WHERE tenant_id=$1 AND target_type='web_chat_session' ORDER BY created_at",
        [tenantId],
      )
    ).rows;
    assert.equal(audit.length, 4);
    assert.equal(
      audit.filter((row) => row.action === "web_chat.session_revoked").length,
      1,
    );
    for (const value of [
      ...tokens,
      origin,
      hash(origin),
      claim.nonceHash,
      session.visitorAddress,
    ])
      assert.ok(!JSON.stringify(audit).includes(value));

    await worker.query("SELECT set_config('app.tenant_id',$1,false)", [
      tenantId,
    ]);
    const scope = {
      tenantId,
      scopeType: "PARTICIPANT",
      scopeValue: session.visitorAddress,
    };
    const exported = await exportWebChatSessions(
      { ...scope, jobType: "EXPORT" },
      exportRows(worker, undefined, {}),
      () => assert.fail(),
    );
    assert.equal(exported.length, 2);
    for (const row of exported) {
      assert.equal(row.visitor_address, session.visitorAddress);
      assert.deepEqual(Object.keys(row).sort(), [
        "connection_id",
        "expires_at",
        "id",
        "issued_at",
        "revision_id",
        "revoked_at",
        "visitor_address",
      ]);
    }
    assert.equal(
      await finalizeWebChatSessions(worker, { ...scope, jobType: "DELETE" }),
      2,
    );
    assert.equal(await store.findSession(loser), null);
    assert.equal(await store.createSession(rejected), false);
    assert.equal(await store.createSession(next, claim), false);
    assert.deepEqual(await second.findSession(anonKey), anon);
    assert.deepEqual(await otherStore.findSession(otherKey), {
      ...session,
      ...otherKey,
    });
    await assert.rejects(
      worker.query("DELETE FROM web_chat_nonce_claims WHERE tenant_id=$1", [
        tenantId,
      ]),
      {
        code: "42501",
      },
    );
    await admin.query(
      `INSERT INTO web_chat_nonce_claims(tenant_id,nonce_hash,claimed_at,expires_at)
       VALUES ($1,$2,now()-interval '2 minutes',now()-interval '1 minute')`,
      [tenantId, hash("past")],
    );

    // Advance the stored session boundary, without sleeps or client time.
    await admin.query(
      "UPDATE web_chat_sessions SET issued_at=now()-interval '2 hours',expires_at=now()-interval '1 hour' WHERE tenant_id=$1",
      [tenantId],
    );
    assert.equal(await second.findSession(anonKey), null);
    const sweep = {
      tenantId,
      scopeType: "TENANT",
      scopeValue: tenantId,
      jobType: "RETENTION_SWEEP",
    };
    const actor = randomUUID(),
      hold = randomUUID();
    await admin.query(
      "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Synthetic operator')",
      [actor, actor, actor + "@example.invalid"],
    );
    await admin.query(
      "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'agent')",
      [tenantId, actor],
    );
    await admin.query(
      `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES ($1,$2,'PARTICIPANT',$3,$4,'Synthetic chat hold',$5)`,
      [
        hold,
        tenantId,
        anon.visitorAddress,
        hash("PARTICIPANT\0" + anon.visitorAddress),
        actor,
      ],
    );
    assert.equal(await finalizeWebChatSessions(worker, sweep), 0);
    assert.equal(await second.findSession(anonKey), null);
    await admin.query(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
      [hold, actor],
    );
    assert.equal(await finalizeWebChatSessions(worker, sweep), 1);
    assert.equal(
      (
        await worker.query(
          "SELECT expires_at FROM web_chat_nonce_claims WHERE tenant_id=$1",
          [tenantId],
        )
      ).rowCount,
      2,
    );
    assert.equal(await second.createSession(next, claim), false);
    assert.equal(await receiptCount(), 3);
    assert.equal(
      await createWebChatSessionStore(db, anonBinding).createSession(anon),
      false,
    );
    // Same UUID on another allowed origin is a separate request. A previous
    // rejection for a spent proof must not have reserved this scope.
    assert.equal(
      await store.createSession({ ...anon, origin: secondOrigin }),
      true,
    );
    for (const state of ["PAUSED", "WORKING", "REVOKED"]) {
      const current = createWebChatSessionStore(db, {
        ...binding,
        requestId: randomUUID(),
      });
      await admin.query(
        "UPDATE messaging_connections SET state=$2,version=version+1 WHERE id=$1",
        [connectionId, state],
      );
      assert.equal(
        await second.findSession({ ...anonKey, origin: secondOrigin }),
        null,
      );
      assert.equal(
        await current.createSession({ ...anon, tokenHash: hash(state) }),
        state === "WORKING",
      );
    }
    assert.equal(
      await finalizeWebChatSessions(worker, { ...sweep, jobType: "DELETE" }),
      2,
    );
    assert.equal(await receiptCount(), 5);
    assert.deepEqual(await otherStore.findSession(otherKey), {
      ...session,
      ...otherKey,
    });
  } finally {
    await Promise.all([
      db.onModuleDestroy(),
      replica.onModuleDestroy(),
      admin.end(),
      worker.end(),
    ]);
  }
}
