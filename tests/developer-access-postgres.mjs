import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { Module } from "../services/control-api/node_modules/@nestjs/common/index.js";
import {
  APP_GUARD,
  NestFactory,
  Reflector,
} from "../services/control-api/node_modules/@nestjs/core/index.js";
import { FastifyAdapter } from "../services/control-api/node_modules/@nestjs/platform-fastify/index.js";
import {
  API_OPERATIONS,
  API_ROUTES,
  MAX_ACTIVE_API_KEYS,
  WEBHOOK_ALERT_FAILURES,
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_RETRY_SECONDS,
} from "../packages/core/dist/developer-api.js";
import { DurableSchedulerRepository } from "../services/connector-worker/dist/services/connector-worker/src/durable-scheduler-repository.js";
import {
  WebhookDeliveryRepository,
  WebhookSender,
} from "../services/connector-worker/dist/services/connector-worker/src/webhook-sender.js";
import { AuthGuard } from "../services/control-api/dist/auth.guard.js";
import { AuthService } from "../services/control-api/dist/auth.service.js";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { DeveloperController } from "../services/control-api/dist/developer.controller.js";
import { registerHttpObservability } from "../services/control-api/dist/http-observability.js";
import { PermissionGuard } from "../services/control-api/dist/permission.guard.js";
import { PublicApiController } from "../services/control-api/dist/public-api.controller.js";
import { SecretCleanupRepository } from "../services/control-api/dist/secret-cleanup.repository.js";
import { deleteUnusedWebhookSecrets } from "../services/control-api/dist/secret-cleanup.service.js";
import { SecretProvisioningService } from "../services/control-api/dist/secret-provisioning.service.js";
import { StructuredLogger } from "../services/control-api/dist/structured-logger.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

/** Two workspaces, the real routes and guards, the real worker queries, and a recorded receiver. */
export async function verifyDeveloperAccess({
  adminUrl,
  appUrl,
  workerConfig,
  cleanupUrl,
}) {
  const environment = {
    DATABASE_URL: appUrl,
    SECRET_CLEANUP_DATABASE_URL: cleanupUrl,
    OIDC_ISSUER: "https://identity.invalid",
    OIDC_AUDIENCE: "wasalx",
  };
  const before = Object.fromEntries(
    Object.keys(environment).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, environment);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  const workerPool = new Pool(workerConfig);
  const database = new DatabaseService();
  const cleanup = new SecretCleanupRepository();
  const vault = new Map();
  let vaultDown = false;
  const secrets = {
    async storeWebhookSigningSecret(reference, hmacKey) {
      if (vaultDown) throw new Error("down");
      vault.set(reference, { hmacKey });
    },
    async deleteSecret(reference) {
      vault.delete(reference);
    },
  };
  let staff;
  class FixtureAuth extends AuthService {
    async authenticate(token, tenantId) {
      return token === "staff" ? staff : super.authenticate(token, tenantId);
    }
  }
  class DeveloperModule {}
  Module({
    controllers: [DeveloperController, PublicApiController],
    providers: [
      Reflector,
      { provide: DatabaseService, useValue: database },
      { provide: SecretProvisioningService, useValue: secrets },
      { provide: AuthService, useFactory: () => new FixtureAuth(database) },
      {
        provide: APP_GUARD,
        useFactory: (auth, reflector) => new AuthGuard(auth, reflector),
        inject: [AuthService, Reflector],
      },
      {
        provide: APP_GUARD,
        useFactory: (reflector) => new PermissionGuard(reflector),
        inject: [Reflector],
      },
    ],
  })(DeveloperModule);
  const app = await NestFactory.create(DeveloperModule, new FastifyAdapter(), {
    logger: new StructuredLogger(),
  });
  registerHttpObservability(app);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const call = async (method, url, body, headers = {}) => {
    const response = await app.inject({ method, url, payload: body, headers });
    return {
      status: response.statusCode,
      body: response.json(),
      headers: response.headers,
    };
  };
  const asStaff = (
    method,
    url,
    body,
    role = "tenant_owner",
    workspace = one,
    over = {},
  ) => {
    staff = {
      subject: "s",
      userId: workspace.user,
      tenantId: workspace.tenant,
      email: "x@example.invalid",
      displayName: "Owner",
      role,
      authenticatedAt: Math.floor(Date.now() / 1_000),
      authenticationMethods: ["mfa"],
      ...over,
    };
    return call(method, `/v1/developer/${url}`, body, {
      authorization: "Bearer staff",
      "x-wasalx-tenant-id": workspace.tenant,
    });
  };
  const asKey = (key, path, headers = {}) =>
    call("GET", path, undefined, {
      authorization: `Bearer ${key}`,
      ...headers,
    });
  const workspace = async (name) => {
    const ids = {
      tenant: randomUUID(),
      user: randomUUID(),
      connection: randomUUID(),
    };
    await admin.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$3,'ACTIVE')",
      [ids.tenant, name, `${name}-${ids.tenant.slice(0, 8)}`],
    );
    await admin.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Owner')",
      [ids.user, ids.user, `${ids.user}@example.invalid`],
    );
    await withFixtureTenant(admin, ids.tenant, async () => {
      await admin.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role,state) VALUES ($1,$2,'tenant_owner','ACTIVE')",
        [ids.tenant, ids.user],
      );
      await admin.query(
        "INSERT INTO tenant_settings (tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
        [ids.tenant],
      );
      await admin.query(
        "INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$2,$3,'WAHA','GOWS','WORKING',$4)",
        [
          ids.connection,
          ids.tenant,
          `${name} number`,
          `secret://${ids.tenant}/connections/${ids.connection}/webhook`,
        ],
      );
    });
    return ids;
  };
  const setConnection = (target, state) =>
    withFixtureTenant(admin, target.tenant, () =>
      admin.query("UPDATE connections SET state=$2 WHERE id=$1 AND tenant_id=$3", [
        target.connection,
        state, target.tenant,
      ]),
    );
  /** One group, case and message. Their setup rows are not under test, so foreign keys are off while they are added. */
  const addRecords = async (target) => {
    const ids = {
      group: randomUUID(),
      binding: randomUUID(),
      case: randomUUID(),
      delivery: randomUUID(),
    };
    await withFixtureTenant(admin, target.tenant, async () => {
      await admin.query("SET LOCAL session_replication_role=replica");
      await admin.query(
        "INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name) VALUES ($1,$2,$3,$4,'Group')",
        [ids.group, target.tenant, target.connection, `${ids.group}@g.us`],
      );
      await admin.query(
        `INSERT INTO group_bindings (id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,default_priority,assignment_mode,
        acknowledgement_template,agent_prefix,retention_days,state,routing_provider,routing_group_id) VALUES ($1,$2,$3,$4,'1','2 normal','UNASSIGNED','ok','','30','ACTIVE','WAHA',$5)`,
        [
          ids.binding,
          target.tenant,
          ids.group,
          randomUUID(),
          `${ids.group}@g.us`,
        ],
      );
      await admin.query(
        `INSERT INTO case_correlations (id,tenant_id,group_binding_id,normalized_reference,zammad_ticket_id,zammad_ticket_number,state)
        VALUES ($1,$2,$3,'REF-1','71','10071','OPEN')`,
        [ids.case, target.tenant, ids.binding],
      );
      await admin.query(
        `INSERT INTO delivery_outbox (id,tenant_id,connection_id,group_binding_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state)
        VALUES ($1,$2,$3,$4,'71','81','private text','text/plain',$5,'QUEUED')`,
        [
          ids.delivery,
          target.tenant,
          target.connection,
          ids.binding,
          ids.delivery,
        ],
      );
    });
    return ids;
  };
  let one, two;
  let output = "";
  const streams = [process.stdout, process.stderr].map((stream) => {
    const { write } = stream;
    stream.write = (chunk, ...rest) => {
      output += chunk;
      return write.call(stream, chunk, ...rest);
    };
    return { stream, write };
  });
  try {
    one = await workspace("developer-one");
    two = await workspace("developer-two");
    const fixtureQuery = (sql, ...args) =>
      withFixtureTenant(admin, one.tenant, () => admin.query(sql, [one.tenant, ...args]));
    const records = await addRecords(one);
    await addRecords(two);

    // Keys: shown once, stored as a digest, limited to their permissions and workspace.
    const input = {
      name: "Reporting",
      scopes: ["connection:read"],
      expiresInDays: 30,
      rateLimitPerMinute: 100_000,
    };
    assert.equal(
      (await asStaff("POST", "api-keys", input, "auditor")).status,
      403,
    );
    assert.equal(
      (
        await asStaff("POST", "api-keys", input, "tenant_owner", one, {
          authenticatedAt: 1,
        })
      ).body.code,
      "REAUTHENTICATION_REQUIRED",
    );
    assert.equal(
      (
        await asStaff("POST", "api-keys", {
          ...input,
          scopes: ["ticket:write"],
        })
      ).status,
      400,
    );
    assert.equal(
      (await asStaff("POST", "api-keys", { ...input, tenantId: two.tenant }))
        .status,
      400,
    );
    // The key is always the server's own random value, never one a caller picks.
    assert.equal(
      (
        await asStaff("POST", "api-keys", {
          ...input,
          key: `wsx_${"A".repeat(43)}`,
        })
      ).status,
      400,
    );
    const created = await asStaff("POST", "api-keys", input);
    assert.equal(created.status, 201);
    const { key, id: keyId } = created.body;
    assert.match(key, /^wsx_[A-Za-z0-9_-]{43}$/u);
    const listed = await asStaff("GET", "api-keys");
    assert.equal(listed.body.length, 1);
    assert.doesNotMatch(
      JSON.stringify(listed.body),
      new RegExp(key.slice(8, -4), "u"),
    );
    const stored = (
      await admin.query("SELECT * FROM api_keys WHERE id=$1", [keyId])
    ).rows[0];
    const expected = await admin.query(
      "SELECT encode(sha256(convert_to($1,'UTF8')),'hex') AS digest",
      [key],
    );
    assert.equal(stored.key_sha256, expected.rows[0].digest);
    assert.equal(stored.key_hint, `${key.slice(0, 8)}…${key.slice(-4)}`);
    assert.equal(stored.rate_limit_per_minute, 100_000);
    assert.equal(stored.request_count, "0");
    assert.equal(stored.error_count, "0");
    assert.equal(stored.quota_exceeded_count, "0");
    assert.ok(!JSON.stringify(stored).includes(key.slice(8, -4)));
    // Exercise the SECURITY DEFINER lookup via the runtime app role, including misses.
    const resolvedKey = await database.resolveApiKey(stored.key_sha256);
    assert.equal(resolvedKey.api_key_id, keyId);
    assert.equal(resolvedKey.rate_limit_per_minute, 100_000);
    assert.equal(await database.resolveApiKey("0".repeat(64)), null);
    await assert.rejects(
      database.rows(one.tenant, "SELECT key_sha256 FROM api_keys"),
      { code: "42501" },
    );

    // Rotation commits the successor and overlap atomically, while preserving the old key during grace.
    const rotated = await asStaff("POST", `api-keys/${keyId}/rotate`, {});
    assert.equal(rotated.status, 201);
    assert.match(rotated.body.key, /^wsx_[A-Za-z0-9_-]{43}$/u);
    assert.equal(rotated.body.rotated_from, keyId);
    assert.equal(rotated.body.overlap_seconds, 3600);
    assert.equal((await asKey(key, "/api/v1/connections")).status, 200);
    assert.equal((await asKey(rotated.body.key, "/api/v1/connections")).status, 200);
    const rotation = (
      await admin.query(
        "SELECT revoked_at,successor_id,overlap_expires_at FROM api_keys WHERE id=$1",
        [keyId],
      )
    ).rows[0];
    assert.equal(rotation.successor_id, rotated.body.id);
    assert.ok(rotation.revoked_at instanceof Date);
    assert.ok(rotation.overlap_expires_at instanceof Date);
    assert.deepEqual(
      (await asStaff("GET", "api-keys", undefined, "tenant_owner", two)).body,
      [],
    );

    // The key alone picks the workspace: naming another one changes nothing.
    const mine = await asKey(key, "/api/v1/connections", {
      "x-wasalx-tenant-id": two.tenant,
    });
    assert.equal(mine.status, 200);
    assert.deepEqual(
      mine.body.data.map((row) => row.id),
      [one.connection],
    );
    assert.deepEqual(
      (
        await asKey(key, `/api/v1/connections?tenantId=${two.tenant}`)
      ).body.data.map((row) => row.id),
      [one.connection],
    );
    assert.equal((await asKey(key, "/api/v1/deliveries")).status, 403);
    assert.equal(
      (
        await asKey(key, "/v1/developer/api-keys", {
          "x-wasalx-tenant-id": one.tenant,
        })
      ).status,
      401,
      "A key opens no staff route",
    );
    assert.equal((await asKey("staff", "/api/v1/connections")).status, 401);
    assert.equal(
      (await asKey(`wsx_${"A".repeat(43)}`, "/api/v1/connections")).status,
      401,
    );
    assert.notEqual(
      (await asStaff("GET", "api-keys")).body[0].last_used_at,
      null,
    );

    // Every published route answers with exactly its published fields.
    const allScopes = [
      ...new Set(API_ROUTES.map((operation) => operation.scope)),
    ];
    const full = (
      await asStaff("POST", "api-keys", {
        name: "All",
        scopes: allScopes,
        expiresInDays: null,
      })
    ).body.key;
    assert.equal(Buffer.from(full.slice(4), "base64url").length, 32);
    assert.notEqual(full, key);
    for (const operation of API_OPERATIONS) {
      const answer = await asKey(full, operation.path);
      assert.equal(answer.status, 200, operation.path);
      assert.ok(answer.body.data.length > 0, operation.path);
      if (operation.id !== "auditEvents")
        assert.equal(
          answer.body.data.length,
          1,
          `${operation.path} holds only this workspace's row`,
        );
      assert.doesNotMatch(JSON.stringify(answer.body), /private text/u);
      for (const row of answer.body.data)
        assert.deepEqual(
          Object.keys(row).sort(),
          operation.fields.map((field) => field.name).sort(),
          operation.path,
        );
    }
    const noteHeaders = {
      authorization: `Bearer ${full}`,
      "idempotency-key": "customer-note-1",
    };
    const disabledNote = await call(
      "POST",
      `/api/v1/groups/${records.group}/notes`,
      { text: "Workspace history is disabled" },
      {
        authorization: `Bearer ${full}`,
        "idempotency-key": "customer-note-disabled",
      },
    );
    assert.equal(disabledNote.status, 404);
    await withFixtureTenant(admin, one.tenant, async () => {
      await admin.query(
        "UPDATE tenant_settings SET group_workspace_enabled=true WHERE tenant_id=$1",
        [one.tenant],
      );
      await admin.query(
        `INSERT INTO group_workspace_settings
          (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
         VALUES ($1,$2,true,now(),90,'RESTRICTED',$3)`,
        [one.tenant, records.group, one.user],
      );
    });
    assert.equal(
      (
        await call(
          "POST",
          `/api/v1/groups/${records.group}/notes`,
          { text: "Not allowed" },
          {
            authorization: `Bearer ${key}`,
            "idempotency-key": "customer-note-denied",
          },
        )
      ).status,
      403,
    );
    const note = await call(
      "POST",
      `/api/v1/groups/${records.group}/notes`,
      { text: "A private integration note" },
      noteHeaders,
    );
    assert.equal(note.status, 201);
    assert.equal(note.headers["x-api-version"], "1");
    assert.equal(note.body.group_id, records.group);
    assert.equal(note.body.duplicate, false);
    const storedNote = (
      await admin.query(
        "SELECT body FROM group_notes WHERE tenant_id=$1 AND id=$2",
        [one.tenant, note.body.id],
      )
    ).rows[0];
    assert.equal(storedNote.body, "A private integration note");
    const replay = await call(
      "POST",
      `/api/v1/groups/${records.group}/notes`,
      { text: "A private integration note" },
      noteHeaders,
    );
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, note.body.id);
    assert.equal(replay.body.duplicate, true);
    await withFixtureTenant(admin, one.tenant, async () => {
      await admin.query(
        `UPDATE group_workspace_settings
            SET capture_enabled=false
          WHERE tenant_id=$1 AND whatsapp_group_id=$2`,
        [one.tenant, records.group],
      );
    });
    const replayAfterCaptureDisabled = await call(
      "POST",
      `/api/v1/groups/${records.group}/notes`,
      { text: "A private integration note" },
      noteHeaders,
    );
    assert.deepEqual(
      {
        status: replayAfterCaptureDisabled.status,
        body: replayAfterCaptureDisabled.body,
        apiVersion: replayAfterCaptureDisabled.headers["x-api-version"],
      },
      {
        status: replay.status,
        body: replay.body,
        apiVersion: replay.headers["x-api-version"],
      },
      "A committed note replays exactly after capture is disabled",
    );
    assert.equal(
      (
        await call(
          "POST",
          `/api/v1/groups/${records.group}/notes`,
          { text: "A different note" },
          noteHeaders,
        )
      ).status,
      409,
    );
    const noteAudit = (
      await admin.query(
        "SELECT actor_type,actor_id,action,target_id,new_value FROM audit_events WHERE tenant_id=$1 AND target_id=$2 AND action='customer_api.group_note_added'",
        [one.tenant, records.group],
      )
    ).rows;
    assert.equal(noteAudit.length, 1);
    assert.equal(noteAudit[0].actor_type, "API_KEY");
    assert.deepEqual(noteAudit[0].new_value, { note_id: note.body.id });
    assert.doesNotMatch(
      JSON.stringify(noteAudit[0].new_value),
      /customer-note-1/u,
    );
    const firstPage = await asKey(full, "/api/v1/audit-events?limit=1");
    const secondPage = await asKey(
      full,
      `/api/v1/audit-events?limit=1&cursor=${firstPage.body.next_cursor}`,
    );
    assert.equal(firstPage.body.data.length, 1);
    assert.notEqual(firstPage.body.data[0].id, secondPage.body.data[0].id);
    assert.equal(
      (await asKey(full, "/api/v1/audit-events?limit=0")).status,
      400,
    );

    // Revoked, expired and suspended all stop at once.
    assert.equal(
      (
        await asStaff(
          "DELETE",
          `api-keys/${keyId}`,
          undefined,
          "tenant_owner",
          two,
        )
      ).status,
      404,
    );
    assert.equal((await asStaff("DELETE", `api-keys/${keyId}`)).status, 200);
    assert.equal((await asKey(key, "/api/v1/connections")).status, 401);
    assert.equal(await database.resolveApiKey(stored.key_sha256), null);
    assert.equal(
      (await asKey(rotated.body.key, "/api/v1/connections")).status,
      200,
    );
    assert.equal((await asStaff("DELETE", `api-keys/${keyId}`)).status, 200);
    assert.deepEqual(
      (
        await admin.query(
          "SELECT successor_id,overlap_expires_at FROM api_keys WHERE id=$1",
          [keyId],
        )
      ).rows,
      [{ successor_id: rotated.body.id, overlap_expires_at: null }],
    );
    const counters = (
      await admin.query(
        "SELECT request_count,error_count,quota_exceeded_count FROM api_keys WHERE id=$1",
        [keyId],
      )
    ).rows[0];
    assert.ok(Number(counters.request_count) > 0);
    assert.ok(Number(counters.error_count) > 0);
    assert.equal(Number(counters.quota_exceeded_count), 0);
    await admin.query("UPDATE tenants SET state='SUSPENDED' WHERE id=$1", [
      one.tenant,
    ]);
    assert.equal((await asKey(full, "/api/v1/connections")).status, 401);
    const fullDigest = (
      await admin.query(
        "SELECT key_sha256 FROM api_keys WHERE tenant_id=$1 AND id=$2",
        [one.tenant, rotated.body.id],
      )
    ).rows[0].key_sha256;
    assert.equal(await database.resolveApiKey(fullDigest), null);
    await admin.query("UPDATE tenants SET state='ACTIVE' WHERE id=$1", [
      one.tenant,
    ]);
    await fixtureQuery("UPDATE api_keys SET expires_at=now()-interval '1 second' WHERE tenant_id=$1");
    assert.equal((await asKey(full, "/api/v1/connections")).status, 401);
    assert.equal(await database.resolveApiKey(fullDigest), null);

    // Race two rotations for one predecessor. Only the winner may issue a secret.
    const issue = (path = "api-keys", body = input) =>
      asStaff("POST", path, body, "tenant_owner", two);
    const rotate = (id) => issue(`api-keys/${id}/rotate`, {});
    const original = await issue();
    assert.equal(original.status, 201);
    const attempts = await Promise.all([
      rotate(original.body.id),
      rotate(original.body.id),
    ]);
    const [winner, loser] = attempts.sort((a, b) => a.status - b.status);
    assert.equal(winner.status, 201);
    assert.equal(loser.status, 409);
    assert.equal(loser.body.code, "API_KEY_NOT_ACTIVE");
    assert.equal(
      (await asKey(original.body.key, "/api/v1/connections")).status,
      200,
    );
    const setGrace = (seconds) =>
      withFixtureTenant(admin, two.tenant, () =>
        admin.query(
          "UPDATE tenant_settings SET api_key_rotation_grace_seconds=$2 WHERE tenant_id=$1",
          [two.tenant, seconds],
        ),
      );
    // Advance just the stored overlap deadline, leaving the key's own expiry in the future.
    await withFixtureTenant(admin, two.tenant, () =>
      admin.query(
        "UPDATE api_keys SET overlap_expires_at=now() WHERE tenant_id=$1 AND id=$2",
        [two.tenant, original.body.id],
      ),
    );
    assert.equal(
      (await asKey(original.body.key, "/api/v1/connections")).status,
      401,
    );
    assert.equal(
      (await asKey(winner.body.key, "/api/v1/connections")).status,
      200,
    );

    // Every predecessor remains usable during grace, so each consumes a slot.
    let current = winner.body;
    for (let count = 1; count < MAX_ACTIVE_API_KEYS; count++) {
      const next = await rotate(current.id);
      assert.equal(next.status, 201);
      current = next.body;
    }
    for (const denied of [await rotate(current.id), await issue()]) {
      assert.equal(denied.status, 409);
      assert.equal(denied.body.code, "API_KEY_LIMIT");
    }
    assert.equal((await asKey(current.key, "/api/v1/connections")).status, 200);
    await setGrace(0);
    const replacement = await rotate(current.id);
    assert.equal(replacement.status, 201);
    assert.equal(replacement.body.overlap_seconds, 0);
    assert.equal((await asKey(current.key, "/api/v1/connections")).status, 401);
    assert.equal(
      (await asKey(replacement.body.key, "/api/v1/connections")).status,
      200,
    );
    assert.equal(
      (
        await admin.query("SELECT overlap_expires_at FROM api_keys WHERE id=$1", [
          current.id,
        ])
      ).rows[0].overlap_expires_at,
      null,
    );
    assert.equal((await issue()).body.code, "API_KEY_LIMIT");
    const credentials = (
      await admin.query("SELECT key_sha256 FROM api_keys WHERE tenant_id=$1", [
        two.tenant,
      ])
    ).rows;
    assert.equal(credentials.length, MAX_ACTIVE_API_KEYS + 2);
    const usable = await Promise.all(
      credentials.map(({ key_sha256 }) => database.resolveApiKey(key_sha256)),
    );
    assert.equal(usable.filter(Boolean).length, MAX_ACTIVE_API_KEYS);
    await withFixtureTenant(admin, two.tenant, () =>
      admin.query(
        "UPDATE api_keys SET expires_at=now() WHERE tenant_id=$1 AND id=$2",
        [two.tenant, winner.body.id],
      ),
    );
    assert.equal(
      (await asKey(winner.body.key, "/api/v1/connections")).status,
      401,
    );
    assert.equal((await issue()).status, 201);

    // Webhooks: only public https addresses, secret shown once, events only for the endpoint's workspace.
    const hook = {
      url: "https://hooks.example.com/in?token=t0ken",
      description: "Main",
      eventTypes: ["connection.updated"],
    };
    for (const url of [
      "http://hooks.example.com/",
      "https://10.0.0.1/",
      "https://2130706433/",
      "https://[::1]/",
      "https://localhost/",
      "https://control-api/",
      "https://vault.internal/",
      "https://hooks.example.com:8443/",
      "https://u:p@hooks.example.com/",
    ])
      assert.equal(
        (await asStaff("POST", "webhooks", { ...hook, url })).body.code,
        "WEBHOOK_URL_INVALID",
        url,
      );
    vaultDown = true;
    assert.equal((await asStaff("POST", "webhooks", hook)).status, 503);
    vaultDown = false;
    assert.deepEqual((await asStaff("GET", "webhooks")).body, []);
    const endpoint = (await asStaff("POST", "webhooks", { ...hook, failureThreshold: 3, circuitCooldownSeconds: 60 })).body;
    assert.partialDeepStrictEqual(endpoint, { failure_threshold: 3, circuit_cooldown_seconds: 60, circuit_state: "CLOSED" });
    assert.equal(Number(endpoint.dlq_count), 0);
    assert.equal((await asStaff("POST", "webhooks", { ...hook, failureThreshold: 2 })).status, 400);
    const other = (await asStaff("POST", "webhooks", hook, "tenant_owner", two))
      .body;
    assert.partialDeepStrictEqual(other, { failure_threshold: 10, circuit_cooldown_seconds: 300 });
    assert.equal((await asStaff("POST", `webhooks/${other.id}/deliveries/replay`, {})).status, 404);
    assert.equal((await asStaff("POST", `webhooks/${other.id}/circuit/reset`)).status, 404);
    assert.match(endpoint.signing_secret, /^whsec_/u);
    const auditorView = await asStaff("GET", "webhooks", undefined, "auditor");
    assert.equal(auditorView.body[0].url, "https://hooks.example.com");
    assert.equal("signing_secret" in auditorView.body[0], false);
    assert.equal(
      (await asStaff("GET", `webhooks/${other.id}/deliveries`)).body.length,
      0,
    );
    assert.equal(
      (await asStaff("POST", `webhooks/${other.id}/test`)).status,
      404,
    );

    const received = [];
    let answer = 200;
    const resolver = {
      async resolve(reference, owner) {
        assert.ok(
          reference.startsWith(
            `secret://tenants/${owner.tenantId}/webhook-endpoints/${owner.endpointId}/`,
          ),
        );
        return vault.get(reference);
      },
    };
    const repository = new WebhookDeliveryRepository(workerPool);
    const sender = new WebhookSender(
      repository,
      resolver,
      async (url, method, headers, body) => {
        received.push({ url: url.href, method, headers, body });
        return { status: answer, headers: {}, body: "ignored" };
      },
    );
    const scheduler = new DurableSchedulerRepository(workerPool);
    const due = async () =>
      (await scheduler.dueWork(1_000))
        .filter((item) => item.workType === "webhook")
        .map((item) => item.tenantId);
    const alerts = async () =>
      (
        await admin.query(
          "SELECT action,dedupe_key AS key,params FROM notification_events WHERE tenant_id=ANY($1::uuid[]) AND kind='webhook.failing' ORDER BY id",
          [[one.tenant, two.tenant]],
        )
      ).rows;
    const log = async () =>
      (await asStaff("GET", `webhooks/${endpoint.id}/deliveries`)).body;

    await setConnection(one, "WORKING");
    assert.deepEqual(await due(), [], "An unchanged state is not an event");
    await setConnection(one, "DEGRADED");
    assert.deepEqual(await due(), [one.tenant]);
    await sender.drainTenant(two.tenant);
    assert.equal(
      received.length,
      0,
      "Another workspace's worker run never sees the event",
    );
    await sender.drainTenant(one.tenant);
    assert.equal(received.length, 1);
    const [message] = received;
    assert.equal(message.url, hook.url);
    const payload = JSON.parse(message.body);
    assert.deepEqual(
      { type: payload.type, data: payload.data },
      {
        type: "connection.updated",
        data: { id: one.connection, status: "degraded" },
      },
    );
    assert.equal(payload.id, message.headers["webhook-id"]);
    const sign = (secret) =>
      `v1,${createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
        .update(
          `${message.headers["webhook-id"]}.${message.headers["webhook-timestamp"]}.${message.body}`,
        )
        .digest("base64")}`;
    assert.equal(
      message.headers["webhook-signature"],
      sign(endpoint.signing_secret),
    );
    assert.equal((await log())[0].state, "SUCCEEDED");
    assert.deepEqual(await due(), []);

    // A replaced secret signs beside the new one, then its stored copy is deleted.
    const replaced = (await asStaff("POST", `webhooks/${endpoint.id}/secret`))
      .body;
    assert.notEqual(replaced.signing_secret, endpoint.signing_secret);
    received.length = 0;
    assert.equal(
      (await asStaff("POST", `webhooks/${endpoint.id}/test`)).status,
      202,
    );
    assert.equal(
      (await asStaff("POST", `webhooks/${endpoint.id}/test`)).body.code,
      "TEST_ALREADY_SENT",
    );
    await sender.drainTenant(one.tenant);
    assert.equal(received[0].headers["webhook-signature"].split(" ").length, 2);
    await fixtureQuery("UPDATE webhook_signing_secrets SET expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND expires_at IS NOT NULL");
    await deleteUnusedWebhookSecrets(cleanup, secrets);
    assert.deepEqual(
      [...vault.values()].map((item) => item.hmacKey).sort(),
      [replaced.signing_secret, other.signing_secret].sort(),
    );

    const health = async () => (await asStaff("GET", "webhooks")).body[0];
    const deliveries = `webhooks/${endpoint.id}/deliveries`;
    const replayPath = `${deliveries}/replay`;
    const reset = `webhooks/${endpoint.id}/circuit/reset`;
    const expireCooldown = () => fixtureQuery("UPDATE webhook_endpoints SET circuit_retry_at=now() WHERE tenant_id=$1 AND id=$2", endpoint.id);
    assert.equal((await asStaff("GET", `${deliveries}?state=INVALID`)).status, 400);
    assert.equal((await asStaff("POST", replayPath, { limit: 101 })).status, 400);
    assert.equal((await asStaff("POST", replayPath, {}, "auditor")).status, 403);
    assert.equal((await asStaff("POST", reset, {}, "auditor")).status, 403);
    assert.ok((await admin.query("SELECT to_regclass('webhook_deliveries_dlq_idx') AS idx")).rows[0].idx);
    assert.deepEqual((await admin.query(`SELECT
      has_column_privilege('wasalx_connector_worker','webhook_endpoints','circuit_state','UPDATE') AS trip,
      has_column_privilege('wasalx_connector_worker','webhook_endpoints','failure_threshold','UPDATE') AS configure,
      has_column_privilege('wasalx_app','webhook_deliveries','dead_letter_reason','UPDATE') AS replay,
      has_column_privilege('wasalx_app','webhook_deliveries','lease_id','UPDATE') AS claim,
      has_schema_privilege('wasalx_developer_executor','app','CREATE') AS create_objects`)).rows[0],
      { trip: true, configure: false, replay: true, claim: false, create_objects: false });
    // Failures wait longer each time, then stop; staff can send again.
    answer = 500;
    received.length = 0;
    const raised = {
      action: "RAISE",
      key: endpoint.id,
      params: { host: "hooks.example.com" },
    };
    const resolved = { action: "RESOLVE", key: endpoint.id, params: {} };
    await setConnection(one, "FAILED");
    for (
      let attempt = 0;
      attempt <= WEBHOOK_RETRY_SECONDS.length;
      attempt += 1
    ) {
      if (attempt >= endpoint.failure_threshold) {
        assert.deepEqual(await due(), []);
        assert.deepEqual(await repository.claim(one.tenant, randomUUID()), []);
        await expireCooldown();
        assert.deepEqual(await due(), [one.tenant]);
      }
      await sender.drainTenant(one.tenant);
      assert.equal(received.length, attempt + 1);
      const [row] = await log();
      assert.equal(
        row.state,
        attempt < WEBHOOK_RETRY_SECONDS.length ? "PENDING" : "DEAD_LETTER",
      );
      assert.equal(row.response_status, 500);
      assert.deepEqual(
        await alerts(),
        attempt + 1 < WEBHOOK_ALERT_FAILURES ? [] : [raised],
        "A long outage raises one alert",
      );
      if (row.state === "PENDING") {
        const wait = (Date.parse(row.available_at) - Date.now()) / 1_000;
        assert.ok(
          Math.abs(wait - WEBHOOK_RETRY_SECONDS[attempt]) < 10,
          `retry ${attempt} waits ${wait}`,
        );
      }
      await fixtureQuery("UPDATE webhook_deliveries SET available_at=now() WHERE tenant_id=$1 AND id=$2", row.id);
    }
    assert.equal(
      new Set(received.map((item) => item.headers["webhook-id"])).size,
      1,
      "Retries keep the event ID",
    );
    assert.equal(
      (await asStaff("GET", "webhooks")).body[0].consecutive_failures,
      WEBHOOK_RETRY_SECONDS.length + 1,
    );
    answer = 204;
    const [failed] = await log();
    assert.equal(failed.dead_letter_reason, "HTTP_ERROR");
    assert.equal(failed.dead_lettered_at, failed.completed_at);
    assert.deepEqual((await asStaff("GET", `${deliveries}?state=DEAD_LETTER`)).body, [failed]);
    const opened = await health();
    assert.equal(opened.circuit_state, "OPEN");
    assert.equal(Date.parse(opened.circuit_retry_at) - Date.parse(opened.circuit_opened_at), 60000);
    assert.equal(Number(opened.failed_count), WEBHOOK_RETRY_SECONDS.length + 1);
    assert.equal(Number(opened.dlq_count), 1);
    assert.equal(opened.last_duration_ms, failed.duration_ms);
    assert.equal((await asStaff("POST", replayPath, {})).body.code, "WEBHOOK_CIRCUIT_OPEN");
    assert.equal(
      (
        await asStaff(
          "POST",
          `webhooks/${endpoint.id}/deliveries/${failed.id}/resend`,
        )
      ).status,
      202,
    );
    assert.equal(
      (
        await asStaff(
          "POST",
          `webhooks/${endpoint.id}/deliveries/${failed.id}/resend`,
        )
      ).body.code,
      "DELIVERY_NOT_FINISHED",
    );
    assert.equal((await log())[0].dead_lettered_at, null);
    assert.equal((await log())[0].dead_letter_reason, null);
    await expireCooldown();
    const recovery = randomUUID();
    const [recovering] = await repository.claim(one.tenant, recovery);
    assert.equal(recovering.probe, true);
    const renamed = { ...hook, state: "ACTIVE", description: "Renamed", expectedVersion: 1 };
    assert.equal((await asStaff("PATCH", `webhooks/${endpoint.id}`, renamed)).body.circuit_state, "HALF_OPEN");
    await repository.finish(one.tenant, recovery, recovering, { delivered: true, responseStatus: 204, errorCode: null, durationMs: 8 });
    assert.equal((await health()).circuit_state, "CLOSED");
    assert.equal(Number((await health()).delivered_count), Number(opened.delivered_count) + 1);
    assert.equal((await log())[0].state, "SUCCEEDED");
    assert.equal(
      (await asStaff("GET", "webhooks")).body[0].consecutive_failures,
      0,
    );
    assert.deepEqual(await alerts(), [raised, resolved]);

    // Competing workers may run three requests together, but must leave later attempts untouched.
    await fixtureQuery(`INSERT INTO webhook_deliveries (tenant_id,endpoint_id,event_id,event_type,payload)
      SELECT $1,$2,gen_random_uuid(),'webhook.test','{}' FROM generate_series(1,20)`, endpoint.id);
    received.length = 0;
    answer = 500;
    await Promise.all([sender.drainTenant(one.tenant), sender.drainTenant(one.tenant)]);
    assert.equal(received.length, 3);
    assert.equal((await health()).circuit_state, "OPEN");
    const held = (await log()).filter(row => row.state === "PENDING");
    assert.equal(held.length, 20);
    assert.equal(held.filter(row => row.attempts === 0 && row.last_attempt_at === null).length, 17);
    await expireCooldown();
    await fixtureQuery("UPDATE webhook_deliveries SET available_at=now() WHERE tenant_id=$1");
    answer = 204;
    assert.deepEqual(await sender.drainTenant(one.tenant), { sent: 20 });
    assert.equal(new Set(received.map(item => item.headers["webhook-id"])).size, 20);
    assert.deepEqual(await alerts(), [raised, resolved, raised, resolved]);

    // Cases and messages report IDs and states, never content.
    const edit = {
      failureThreshold: 5, circuitCooldownSeconds: 90,
      url: hook.url,
      description: "",
      eventTypes: [...WEBHOOK_EVENT_TYPES],
      state: "ACTIVE",
      expectedVersion: 2,
    };
    assert.equal(
      (await asStaff("PATCH", `webhooks/${endpoint.id}`, edit)).body.version,
      3,
    );
    assert.equal(
      (await asStaff("PATCH", `webhooks/${endpoint.id}`, edit)).body.code,
      "VERSION_CONFLICT",
    );
    assert.partialDeepStrictEqual(await health(), { failure_threshold: 5, circuit_cooldown_seconds: 90 });
    received.length = 0;
    await withFixtureTenant(admin, one.tenant, async () => {
      await admin.query(
        "UPDATE case_correlations SET state='RESOLVED' WHERE id=$1 AND tenant_id=$2",
        [records.case, one.tenant],
      );
      await admin.query("UPDATE delivery_outbox SET state='SENT' WHERE id=$1 AND tenant_id=$2", [
        records.delivery, one.tenant,
      ]);
    });
    await sender.drainTenant(one.tenant);
    assert.deepEqual(
      received
        .map((item) => JSON.parse(item.body))
        .map(({ type, data }) => ({ type, data }))
        .sort((a, b) => a.type.localeCompare(b.type)),
      [
        {
          type: "case.updated",
          data: {
            id: records.case,
            status: "resolved",
            ticket_id: "71",
            ticket_number: "10071",
          },
        },
        {
          type: "delivery.updated",
          data: {
            id: records.delivery,
            status: "sent",
            ticket_id: "71",
            connection_id: one.connection,
          },
        },
      ],
    );

    // Replay only the oldest matching rows and hold one leased probe across workers.
    const [first, second] = await log();
    await fixtureQuery(`UPDATE webhook_deliveries SET state='DEAD_LETTER',dead_letter_reason='HTTP_ERROR',
      dead_lettered_at=CASE WHEN id=$2 THEN now()-interval '1 minute' ELSE now() END
      WHERE tenant_id=$1 AND id IN ($2,$3)`, first.id, second.id);
    const bulk = await asStaff("POST", replayPath, { deliveryIds: [second.id, first.id], limit: 1 });
    assert.equal(bulk.status, 202);
    assert.deepEqual(bulk.body, { replayed: 1, ids: [first.id] });
    assert.equal(Number((await health()).dlq_count), 1);
    const queued = (await log()).find(row => row.id === first.id);
    assert.partialDeepStrictEqual(queued, { state: "PENDING", attempts: 0, dead_lettered_at: null, dead_letter_reason: null });
    assert.deepEqual((await asStaff("POST", replayPath, {})).body, { replayed: 1, ids: [second.id] });
    await fixtureQuery(`UPDATE webhook_endpoints SET circuit_state='OPEN',consecutive_failures=3,
      circuit_opened_at=now(),circuit_retry_at=now() WHERE tenant_id=$1 AND id=$2`, endpoint.id);
    const lease = randomUUID();
    const [abandoned] = await repository.claim(one.tenant, lease);
    assert.equal(abandoned.probe, true);
    assert.equal((await health()).circuit_state, "HALF_OPEN");
    assert.deepEqual(await due(), []);
    assert.deepEqual(await repository.claim(one.tenant, randomUUID()), []);
    await expireCooldown();
    assert.deepEqual(await due(), [], "No second probe while a send still has a lease");
    assert.deepEqual(await repository.claim(one.tenant, randomUUID()), []);
    await fixtureQuery("UPDATE webhook_deliveries SET lease_expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2", abandoned.id);
    await expireCooldown();
    const leases = [randomUUID(), randomUUID()];
    const jobs = await Promise.all(leases.map(id => repository.claim(one.tenant, id)));
    assert.equal(jobs.flat().length, 1);
    const [probe] = jobs.flat();
    assert.equal(probe.probe, true);
    const probeFailure = { delivered: false, responseStatus: 500, errorCode: "HTTP_ERROR", durationMs: 12 };
    await repository.finish(one.tenant, lease, abandoned, probeFailure);
    assert.equal((await health()).circuit_state, "HALF_OPEN");
    const cleared = (await asStaff("POST", reset)).body;
    assert.partialDeepStrictEqual(cleared, { circuit_state: "CLOSED", circuit_opened_at: null, circuit_retry_at: null, consecutive_failures: 0 });
    await repository.finish(one.tenant, leases[jobs.findIndex(batch => batch.length)], probe, probeFailure);
    assert.equal((await health()).consecutive_failures, 0);
    await fixtureQuery("UPDATE webhook_deliveries SET available_at=now() WHERE tenant_id=$1");
    await sender.drainTenant(one.tenant);
    assert.deepEqual(await alerts(), [raised, resolved, raised, resolved, resolved]);

    // Turning a webhook off closes its alert.
    await fixtureQuery("UPDATE webhook_endpoints SET consecutive_failures=$3 WHERE tenant_id=$1 AND id=$2", endpoint.id, WEBHOOK_ALERT_FAILURES);

    // A paused endpoint gets no events. Old log entries are removed.
    assert.equal(
      (
        await asStaff("PATCH", `webhooks/${endpoint.id}`, {
          ...edit,
          state: "PAUSED",
          expectedVersion: 3,
        })
      ).body.version,
      4,
    );
    assert.deepEqual(await alerts(), [raised, resolved, raised, resolved, resolved, resolved]);
    assert.equal((await asStaff("POST", replayPath, {})).body.code, "WEBHOOK_PAUSED");
    const size = (await log()).length;
    await setConnection(one, "WORKING");
    assert.equal((await log()).length, size);
    await fixtureQuery("UPDATE webhook_deliveries SET completed_at=now()-interval '31 days' WHERE tenant_id=$1");
    assert.deepEqual(await due(), [one.tenant]);
    await sender.drainTenant(one.tenant);
    assert.deepEqual(await log(), []);

    // The worker role cannot read keys, and no runtime role can read another workspace's rows.
    const worker = await workerPool.connect();
    try {
      await assert.rejects(worker.query("SELECT 1 FROM api_keys"), {
        code: "42501",
      });
      await worker.query("SELECT set_config('app.tenant_id',$1,false)", [
        two.tenant,
      ]);
      assert.deepEqual(
        (await worker.query("SELECT id FROM webhook_endpoints")).rows,
        [{ id: other.id }],
      );
    } finally {
      worker.release(true);
    }

    assert.equal(
      (await asStaff("DELETE", `webhooks/${endpoint.id}`)).status,
      200,
    );
    await deleteUnusedWebhookSecrets(cleanup, secrets);
    assert.deepEqual(
      [...vault.values()].map((item) => item.hmacKey),
      [other.signing_secret],
    );
    const audit = (
      await admin.query(
        "SELECT action,target_id,previous_value,new_value FROM audit_events WHERE tenant_id=$1 AND action LIKE 'developer.%' ORDER BY created_at,id",
        [one.tenant],
      )
    ).rows;
    assert.deepEqual(
      audit.map((row) => row.action),
      [
        "developer.api_key_created",
        "developer.api_key_rotated",
        "developer.api_key_created",
        "developer.api_key_revoked",
        "developer.webhook_created",
        "developer.webhook_secret_replaced",
        "developer.webhook_test_queued",
        "developer.webhook_event_resent",
        "developer.webhook_updated",
        "developer.webhook_updated",
        "developer.webhook_dlq_replayed",
        "developer.webhook_dlq_replayed",
        "developer.webhook_circuit_reset",
        "developer.webhook_updated",
        "developer.webhook_deleted",
      ],
    );
    assert.deepEqual(audit[10].new_value, { count: 1, deliveryIds: [first.id] });
    assert.deepEqual(audit[12].previous_value, { state: "HALF_OPEN" });
    assert.deepEqual(audit[12].new_value, { state: "CLOSED" });
    assert.equal(audit[1].target_id, keyId);
    assert.deepEqual(audit[1].new_value, {
      successorId: rotated.body.id,
      overlapSeconds: 3600,
      rateLimitPerMinute: input.rateLimitPerMinute,
    });
    assert.equal(audit[3].target_id, keyId);
    assert.doesNotMatch(JSON.stringify(audit), /wsx_|whsec_|t0ken/u);
    // Even an unexpected failure that names the key is logged without it.
    const { resolveApiKey } = database;
    database.resolveApiKey = async () => {
      throw new Error(`could not look up ${full}`);
    };
    const failure = await asKey(full, "/api/v1/connections");
    database.resolveApiKey = resolveApiKey;
    assert.equal(failure.status, 500);
    assert.doesNotMatch(JSON.stringify(failure.body), /wsx_/u);
    assert.match(output, /"event":"nestjs\.error"/u);
    assert.doesNotMatch(output, /wsx_|whsec_/u);
    for (const secret of [key, full])
      assert.ok(!output.includes(secret.slice(8, -4)));
  } finally {
    for (const { stream, write } of streams) stream.write = write;
    await app.close();
    await cleanup.onModuleDestroy();
    await workerPool.end();
    await admin.end();
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}
