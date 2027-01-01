import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { providerCapabilities } from "../packages/core/dist/messaging-providers.js";
import { metaCredentialRotationReference } from "../services/control-api/dist/connection-secret-reference.js";
import { createMetaSocialActivation } from "../services/control-api/dist/meta-social-activation.js";
import { protocol } from "../services/control-api/dist/meta-social-oauth.config.js";
import {
  reserveMessagingConnection,
  stageMessagingConnection,
} from "../services/control-api/dist/messaging-provisioning.js";
import { createMetaSocialGrantLoader } from "../services/connector-worker/dist/services/connector-worker/src/meta-social-grants.js";

const denied = { message: "META_SOCIAL_ACTIVATION" };
const forbidden = { code: "42501" };
const signal = new AbortController().signal;
const graphVersion = "v24.0";
const appId = "11000000000000001";
const issuedAt = 1_700_000_000;
const expiry = 4_070_908_800;

export async function withSocialSetup(client, tenantId, run, commit = false) {
  const query = (sql, args) => client.query(sql, args);
  const rows = async (sql, args) => (await query(sql, args)).rows;
  await query("BEGIN");
  try {
    await query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await query(
      "INSERT INTO tenant_settings(tenant_id) VALUES ($1) ON CONFLICT DO NOTHING",
      [tenantId],
    );
    const [owner] = await rows(
      `SELECT u.id AS "userId",u.oidc_subject AS subject,u.email,m.role
         FROM tenant_memberships m JOIN users u ON u.id=m.user_id
        WHERE m.tenant_id=$1 AND m.role='tenant_owner' AND m.state='ACTIVE'`,
      [tenantId],
    );
    const actor = {
      ...owner,
      tenantId,
      authenticationMethods: ["mfa"],
      authenticatedAt: Math.floor(Date.now() / 1000),
    };
    const db = {
      async withTenant(id, work) {
        assert.equal(id, tenantId);
        return work(client);
      },
    };
    await query("SET LOCAL ROLE wasalx_app");
    const targets = [
      {
        provider: "instagram",
        authMode: "INSTAGRAM_LOGIN",
        accountId: "22000000000000002",
      },
      {
        provider: "instagram",
        authMode: "PAGE_OAUTH",
        accountId: "33000000000000003",
        pageId: "44000000000000004",
      },
      {
        provider: "messenger",
        authMode: "PAGE_OAUTH",
        accountId: "44000000000000004",
        pageId: "44000000000000004",
      },
    ];
    const setup = async (target) => {
      const { provider, authMode, accountId, pageId } = target;
      const requestId = randomUUID();
      const staged = await stageMessagingConnection(db, actor, requestId, {
        provider,
        name: "Synthetic social",
      });
      const { connectionId } = staged;
      const receipt = await reserveMessagingConnection(db, actor, requestId, {
        provider,
        connectionId,
        expectedVersion: staged.version,
      });
      const secretReference = metaCredentialRotationReference(
        tenantId,
        connectionId,
        randomUUID(),
      );
      const expiresAt = provider === "messenger" ? null : expiry;
      const binding = {
        ...target,
        appId,
        secretReference,
        issuedAt,
        expiresAt,
        scopes: protocol(target).scopes.split(","),
      };
      const settings = {
        tenantId,
        connectionId,
        accountId,
        authMode,
        graphVersion,
        secretRef: secretReference,
        ...(provider === "instagram" && pageId ? { pageId } : {}),
      };
      return { owner, requestId, receipt, binding, settings };
    };
    const result = await run(setup, targets);
    await query(commit ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await query("ROLLBACK");
    throw error;
  }
}

// Use the tenant-isolation fixtures and a rollback-only outer transaction.
// Savepoints model the callback's withTenant boundary, including failed SQL.
export async function verifyMetaSocialGrants(client, tenantId, other) {
  const query = (sql, args) => client.query(sql, args);
  const rows = async (sql, args) => (await query(sql, args)).rows;
  const scope = (tenant) =>
    query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
  const asApp = () => query("SET LOCAL ROLE wasalx_app");
  const asWorker = () => query("SET LOCAL ROLE wasalx_connector_worker");
  const load = createMetaSocialGrantLoader(client);
  const rollback = async (work) => {
    await query("SAVEPOINT isolated");
    try {
      await work();
    } finally {
      await query("ROLLBACK TO SAVEPOINT isolated");
      await query("RELEASE SAVEPOINT isolated");
    }
  };
  const reject = (work, error = denied) =>
    rollback(() => assert.rejects(work, error));

  await withSocialSetup(client, tenantId, async (setup, targets) => {
    for (const target of targets) {
      const { provider, authMode, accountId } = target;
      const { owner, requestId, receipt, binding, settings } =
        await setup(target);
      const { connectionId, channelType } = receipt;
      const { secretReference, expiresAt } = binding;
      let route;
      const publish = (
        issue,
        proof = binding,
        config = settings,
        reserved = receipt,
      ) => createMetaSocialActivation(issue)(client, reserved, proof, config);
      const unexpected = async () =>
        assert.fail("Invalid setup reached route issuance");
      const handoff = async (tx, value) => {
        assert.equal(tx, client);
        route = value;
        const { revisionId } = value;
        assert.deepEqual(value, {
          tenantId,
          connectionId,
          revisionId,
          connectionVersion: "3",
          channelType,
          provider,
        });
        assert.deepEqual(
          await rows(
            `SELECT r.configuration,r.created_by,r.capability_snapshot,g.id
             FROM messaging_connections c JOIN messaging_connection_revisions r
               ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
             JOIN meta_social_grants g ON g.tenant_id=c.tenant_id AND g.id=r.id
            WHERE c.id=$1 AND c.version=3 AND c.state='WORKING' AND r.state='ACTIVE' AND r.published_at IS NOT NULL
              AND c.secret_reference=$2 AND c.provider_connection_id=$3`,
            [connectionId, secretReference, accountId],
          ),
          [
            {
              configuration: settings,
              created_by: owner.userId,
              capability_snapshot: providerCapabilities[provider],
              id: revisionId,
            },
          ],
        );
        return true;
      };
      await reject(() =>
        publish(unexpected, binding, settings, { ...receipt, version: 3 }),
      );
      await reject(() =>
        publish(unexpected, binding, settings, {
          ...receipt,
          actorId: randomUUID(),
        }),
      );
      await reject(() =>
        publish(unexpected, binding, { ...settings, accessToken: "synthetic" }),
      );
      for (const bad of [
        { appId: "invalid" },
        { scopes: [] },
        { expiresAt: issuedAt + 1 },
        { expiresAt: expiry * 1000 },
        { issuedAt: expiry + 1, expiresAt: expiry + 2 },
        ...(authMode === "INSTAGRAM_LOGIN"
          ? [{ expiresAt: null }, { pageId: "123456" }]
          : [{ pageId: undefined }]),
      ])
        await reject(() => publish(unexpected, { ...binding, ...bad }));
      for (const ref of [
        secretReference.split("/rotations/")[0],
        metaCredentialRotationReference(other, connectionId, randomUUID()),
      ])
        await reject(() =>
          publish(
            unexpected,
            { ...binding, secretReference: ref },
            { ...settings, secretRef: ref },
          ),
        );
      await scope(other);
      await reject(() => publish(unexpected));
      await scope(tenantId);
      await reject(() =>
        publish(async (...args) => {
          await handoff(...args);
          return false;
        }),
      );
      await reject(
        () =>
          publish(async () => {
            throw new Error("synthetic route failure");
          }),
        /synthetic route failure/u,
      );
      assert.deepEqual(
        await rows(
          `SELECT state,version,secret_reference,active_revision_id,
                (SELECT count(*) FROM meta_social_grants WHERE connection_id=$1) AS grants,
                (SELECT count(*) FROM messaging_connection_revisions WHERE connection_id=$1) AS revisions
           FROM messaging_connections WHERE id=$1`,
          [connectionId],
        ),
        [
          {
            state: "PROVISIONING",
            version: "2",
            secret_reference: null,
            active_revision_id: null,
            grants: "0",
            revisions: "0",
          },
        ],
      );
      assert.equal(await publish(handoff), true);
      await query("SET CONSTRAINTS ALL IMMEDIATE");
      await query("SET CONSTRAINTS ALL DEFERRED");
      await reject(() => publish(unexpected));
      const key = {
        tenantId,
        connectionId,
        revisionId: route.revisionId,
        connectionVersion: "3",
      };
      const expected = {
        ...key,
        ...target,
        appId,
        graphVersion,
        secretReference,
        expiresAt,
        state: "ACTIVE",
      };
      assert.deepEqual(
        await rows(
          `SELECT actor_id,request_id,new_value FROM audit_events WHERE tenant_id=$1
           AND target_type='meta_social_grants' AND target_id=$2 AND action='messaging.insert'`,
          [tenantId, key.revisionId],
        ),
        [
          {
            actor_id: owner.userId,
            request_id: requestId,
            new_value: { table: "meta_social_grants", operation: "INSERT" },
          },
        ],
      );
      assert.deepEqual(
        await rows(
          `SELECT actor_id,request_id,new_value FROM audit_events WHERE tenant_id=$1
          AND target_id=$2 AND action='messaging.connection.activated' AND actor_type='USER'`,
          [tenantId, connectionId],
        ),
        [
          {
            actor_id: owner.userId,
            request_id: requestId,
            new_value: {
              provider,
              channelType,
              revisionId: key.revisionId,
              connectionVersion: "3",
            },
          },
        ],
      );
      await reject(() => query("DELETE FROM meta_social_grants"), forbidden);
      await reject(
        () => query("UPDATE meta_social_grants SET expires_at=NULL"),
        forbidden,
      );
      await asWorker();
      await reject(
        () => query("INSERT INTO meta_social_grants DEFAULT VALUES"),
        forbidden,
      );
      await reject(
        () => query("UPDATE meta_social_grants SET expires_at=NULL"),
        forbidden,
      );
      assert.deepEqual(await load(key, signal), expected);
      assert.equal(await load(key, AbortSignal.abort()), null);
      for (const stale of [
        { tenantId: other },
        { revisionId: randomUUID() },
        { connectionId: randomUUID() },
        { connectionVersion: "2" },
        { connectionVersion: "03" },
        { accountId },
      ])
        assert.equal(await load({ ...key, ...stale }, signal), null);
      await scope(other);
      assert.deepEqual(await rows("SELECT id FROM meta_social_grants"), []);
      assert.equal(await load(key, signal), null);
      await scope(tenantId);
      for (const mutation of [
        "DELETE FROM meta_social_grants WHERE id=$1",
        "UPDATE meta_social_grants SET expires_at=issued_at+1 WHERE id=$1",
        "UPDATE meta_social_grants SET graph_version='v25.0' WHERE id=$1",
        "UPDATE messaging_provider_adapters SET version=version+1 WHERE provider_key=$1",
        "UPDATE messaging_channel_types SET state='RETIRED' WHERE channel_key=$1",
      ])
        await rollback(async () => {
          await query("RESET ROLE");
          const id = mutation.includes("provider_key")
            ? provider
            : mutation.includes("channel_key")
              ? channelType
              : key.revisionId;
          assert.equal(
            (await query(mutation + " AND tenant_id=$2", [id, tenantId]))
              .rowCount,
            1,
          );
          await asWorker();
          assert.equal(await load(key, signal), null);
        });
      await rollback(async () => {
        await query("RESET ROLE");
        await query(
          `INSERT INTO privacy_jobs(tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key)
           VALUES ($1::uuid,'DELETE','TENANT',$1::text,'DELETE_TICKETS',$2)`,
          [tenantId, randomUUID()],
        );
        await asWorker();
        assert.equal(await load(key, signal), null);
      });
      await rollback(async () => {
        await query("RESET ROLE");
        await scope("");
        await query(
          "DELETE FROM messaging_connections WHERE tenant_id=$1 AND id=$2",
          [tenantId, connectionId],
        );
        assert.deepEqual(
          await rows("SELECT id FROM meta_social_grants WHERE id=$1", [
            key.revisionId,
          ]),
          [],
        );
      });
      assert.deepEqual(await load(key, signal), expected);
      await asApp();
      await query(
        "UPDATE messaging_connections SET state='REVOKED',version=version+1 WHERE id=$1",
        [connectionId],
      );
      await asWorker();
      assert.equal(await load(key, signal), null);
      assert.equal(
        await load({ ...key, connectionVersion: "4" }, signal),
        null,
      );
      await asApp();
      await query(
        "UPDATE messaging_connections SET state='WORKING',version=version+1 WHERE id=$1",
        [connectionId],
      );
      await asWorker();
      assert.equal(
        await load({ ...key, connectionVersion: "5" }, signal),
        null,
      );
      await asApp();
    }
  });
}
