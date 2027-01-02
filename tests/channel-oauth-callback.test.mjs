import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadChannelOAuthApps } from "../services/connector-worker/dist/services/connector-worker/src/channel-oauth-apps.js";
import {
  completeChannelOAuth,
  startChannelOAuth,
} from "../services/control-api/dist/channel-oauth-callback.js";

const now = Date.UTC(2026, 0, 1);
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const tenantId = uuid(1),
  connectionId = uuid(2),
  actorId = uuid(3);
const approvalId = uuid(4),
  primaryId = uuid(5),
  refreshId = uuid(6);
const redirectUri = "https://portal.example.test/tiktok/";
const scope =
  "message.list.send,message.list.read,user.account.type,message.list.manage";
const accessToken = "synthetic-access-token";
const refreshToken = "synthetic-refresh-token";
const denied = { message: "Messaging setup changed or is unavailable" };

function registration(t, provider, offline) {
  const folder = mkdtempSync(join(tmpdir(), "channel-callback-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const file = join(folder, "apps.json");
  const target = { tenantId, connectionId, provider, version: 2 };
  const stage = {
    ...target,
    actorId,
    state: "PROVISIONING",
    channelType: provider.toUpperCase(),
  };
  const verifiedScopes = [
    "users.read",
    "tweet.read",
    ...(offline ? ["offline.access"] : []),
  ];
  const app = {
    ...target,
    rotationId: uuid(7),
    accountApprovalId: approvalId,
    enabled: true,
    ...(provider === "x"
      ? {
          redirectUri: "https://portal.example.test/x",
          mode: "confidential",
          clientId: "fixture",
          accountId: null,
          verifiedScopes,
          meteredApproved: true,
        }
      : {
          redirectUri,
          businessId: null,
          appId: "456",
          businessMessagingApproved: true,
          privacyReviewPassed: true,
          accountsApiApproved: true,
          regionalEligibilityVerified: true,
          authorizationUrl:
            "https://www.tiktok.com/v2/auth/authorize?" +
            new URLSearchParams({
              client_key: "fixture",
              response_type: "code",
              redirect_uri: redirectUri,
              scope,
            }),
        }),
  };
  const write = (accounts) =>
    writeFileSync(
      file,
      JSON.stringify({ schemaVersion: 1, apps: [app], accounts }),
    );
  write([]);
  const pinned = {
    ...stage,
    ...loadChannelOAuthApps(file).registration(stage),
  };
  const replace = (changes) =>
    write([
      {
        ...target,
        revisionId: pinned.revisionId,
        approvalId,
        consentVerified: true,
        revoked: false,
        validFromMs: now,
        expiresAtMs: now + 600000,
        ...(provider === "x"
          ? {
              accountId: "123",
              scopes: verifiedScopes,
              appEntitled: true,
              meteredApproved: true,
            }
          : {
              businessId: "business",
              signupCountry: "SA",
              signupRegion: "REST_OF_WORLD",
              ownerOver18: true,
            }),
        ...changes,
      },
    ]);
  replace();
  return { apps: loadChannelOAuthApps(file), pinned, replace, verifiedScopes };
}

function database(live) {
  const row = (record) => ({ rowCount: 1, rows: [record] });
  const empty = { rowCount: 0, rows: [] };
  const client = {
    async query(sql, args) {
      if (sql.includes("lock_current_operator_principal"))
        return row({ role: live.role });
      if (sql.includes("privileged_reauth_minutes"))
        return row({ privileged_reauth_minutes: 15 });
      if (sql.includes("FROM tenant_memberships")) {
        assert.deepEqual(args, [tenantId, actorId, live.role]);
        return row({ id: uuid(8) });
      }
      if (sql.includes("SELECT set_config('app.actor_id'")) {
        assert.deepEqual(args, [actorId, "synthetic"]);
        return row({});
      }
      if (sql.includes("FROM messaging_provider_adapters"))
        return row({
          channel_id: uuid(9),
          adapter_id: uuid(10),
          channel_version: "1",
          adapter_version: "1",
        });
      if (sql.includes("SELECT active_revision_id FROM messaging_connections"))
        return row({ active_revision_id: null });
      if (sql.includes("SELECT FROM messaging_connection_revisions"))
        return empty;
      if (sql.includes("INSERT INTO audit_events")) return row({});
      if (sql.includes("INSERT INTO messaging_oauth_attempts")) {
        live.attempt = {
          key: args.slice(0, 5),
          expires_at: args[5],
          sealed_state: args[6],
        };
        return row({});
      }
      const attempt = live.attempt;
      assert.ok(sql.includes("messaging_oauth_attempts"));
      if (
        !attempt ||
        attempt.expires_at.getTime() <= Date.now() ||
        !attempt.key.every((value, index) => value === args[index])
      )
        return empty;
      if (sql.includes("SET callback_hash=NULL")) {
        if (
          !attempt.consumed ||
          !attempt.callbackHash ||
          args[5] !== attempt.callbackHash
        )
          return empty;
        attempt.callbackHash = null;
        live.claimedOn = client;
        live.onClaim?.();
        return row({});
      }
      if (attempt.consumed) return empty;
      if (sql.includes("SET consumed=true")) {
        attempt.consumed = true;
        attempt.callbackHash = args[5];
        attempt.sealed_state = null;
      }
      return row(attempt);
    },
  };
  return {
    async withTenant(id, operation) {
      assert.equal(id, tenantId);
      const before = structuredClone(live.attempt);
      try {
        return await operation(client);
      } catch (error) {
        live.attempt = before;
        throw error;
      }
    },
  };
}

async function fixture(t, provider, offline = true) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const { apps, pinned, replace, verifiedScopes } = registration(
    t,
    provider,
    offline,
  );
  const live = {
    role: "tenant_owner",
    requests: [],
    writes: [],
    published: [],
    linkedId: provider === "x" ? "123" : "business",
  };
  const principal = {
    tenantId,
    userId: actorId,
    role: live.role,
    authenticatedAt: now / 1000,
    authenticationMethods: ["mfa"],
  };
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  const refs = {
    primary: prefix + primaryId,
    ...(provider === "tiktok" || offline
      ? { refresh: prefix + refreshId }
      : {}),
  };
  const worker = {
    secrets: {
      async resolve() {
        live.onSecret?.();
        return { value: "synthetic-app-secret" };
      },
    },
    async fetchImpl(url) {
      assert.ok(live.attempt.consumed);
      live.requests.push(String(url));
      live.onRequest?.();
      const token = {
        token_type: "Bearer",
        access_token: accessToken,
        expires_in: 3600,
      };
      if (provider === "x")
        return Response.json(
          live.requests.length === 1
            ? {
                ...token,
                scope: verifiedScopes.join(" "),
                ...(offline ? { refresh_token: refreshToken } : {}),
              }
            : { data: { id: live.linkedId } },
        );
      return Response.json({
        code: 0,
        data: [
          {
            ...token,
            refresh_token: refreshToken,
            refresh_token_expires_in: 7200,
            open_id: live.linkedId,
            scope,
          },
          { app_id: "456", creator_id: live.linkedId, scope },
          { has_advanced_access: true },
        ][live.requests.length - 1],
      });
    },
  };
  const options = {
    principal,
    scope: pinned,
    requestId: "synthetic",
    db: database(live),
    secrets: {
      resolveHmac: async () => Buffer.alloc(32, 1).toString("base64url"),
    },
    apps: {
      ...apps,
      x: (deps) => apps.x({ ...worker, ...deps }),
      tiktok: (deps) => apps.tiktok({ ...worker, ...deps }),
    },
    writer: {
      async storeMessagingCredential(ref, value, writeBefore) {
        assert.equal(writeBefore, new Date(now + 60000).toISOString());
        live.writes.push([ref, value]);
        live.onWrite?.();
      },
    },
    async stageMessagingCredentials(
      db,
      writer,
      actor,
      requestId,
      target,
      values,
    ) {
      assert.equal(db, options.db);
      assert.deepEqual(actor, principal);
      assert.equal(requestId, "synthetic");
      assert.deepEqual(target, { connectionId, provider, expectedVersion: 2 });
      for (const [key, value] of Object.entries(values))
        await writer.storeMessagingCredential(
          refs[key],
          value,
          new Date(now + 60000).toISOString(),
        );
      return { stageId: uuid(11), version: 2 };
    },
    async adoptMessagingCredentials(
      db,
      actor,
      requestId,
      target,
      id,
      activate,
    ) {
      assert.deepEqual(target, { connectionId, provider, expectedVersion: 2 });
      assert.equal(id, uuid(11));
      await db.withTenant(actor.tenantId, async (client) => {
        await activate(client, Object.freeze({ ...refs, ...live.substitute }));
        live.afterPublish?.();
      });
    },
    async publish(client, publication) {
      assert.equal(client, live.claimedOn);
      assert.equal(live.attempt.callbackHash, null);
      live.published.push(publication);
      live.onPublish?.();
    },
  };
  const url = await startChannelOAuth(options);
  assert.doesNotMatch(url, /secret:|synthetic-|claimId|access_token/u);
  assert.deepEqual(live.requests, []);
  const state = new URL(url).searchParams.get("state");
  const params = new URLSearchParams({
    state,
    code: "fixture",
    accountId: "456",
    businessId: "substitute",
    scope: "extra",
  });
  const run = () => completeChannelOAuth(options, params);
  return { live, options, run, replace, refs, pinned, verifiedScopes };
}

for (const [provider, offline] of [
  ["x", true],
  ["x", false],
  ["tiktok", true],
]) {
  test(`${provider} publishes one verified grant with ${offline ? "two slots" : "only primary"}`, async (t) => {
    const { live, run, refs, pinned, verifiedScopes } = await fixture(
      t,
      provider,
      offline,
    );
    assert.equal(await run(), undefined);
    assert.deepEqual(live.writes, [
      [refs.primary, { accessToken }],
      ...(offline ? [[refs.refresh, { value: refreshToken }]] : []),
    ]);
    assert.equal(live.published.length, 1);
    const [publication] = live.published;
    assert.deepEqual(publication.scope, pinned);
    assert.deepEqual(publication.refs, refs);
    assert.deepEqual(publication.oauth, {
      provider,
      primaryId,
      ...(offline ? { refreshId } : {}),
      approvalId,
      registrationDigest: pinned.revisionId,
      registrationVersion: 2,
      expiresAtMs: now + 3600000,
      ...(provider === "x"
        ? {
            accountId: "123",
            clientId: "fixture",
            mode: "confidential",
            scopes: verifiedScopes.sort(),
          }
        : {
            businessId: "business",
            appId: "456",
            hasAdvancedAccess: true,
            scope: scope.split(",").sort().join(","),
            refreshTokenExpiresAtMs: now + 7200000,
          }),
    });
    const { apps, registration, ...identity } = publication.identity;
    assert.deepEqual(registration, pinned);
    assert.deepEqual(
      identity,
      provider === "x"
        ? { provider, accountId: "123" }
        : { provider, businessId: "business" },
    );
    assert.equal(
      apps.accountProof(registration, live.linkedId).approvalId,
      approvalId,
    );
    assert.doesNotMatch(
      JSON.stringify(publication),
      /synthetic-|claimId|stateHash/u,
    );
    assert.equal(live.attempt.callbackHash, null);
    await assert.rejects(run(), denied);
    assert.equal(live.requests.length, provider === "x" ? 2 : 3);
    assert.equal(live.published.length, 1);
  });
}

for (const provider of ["x", "tiktok"]) {
  test(`${provider} refuses a new redirect after withdrawal`, async (t) => {
    const { live, options, replace } = await fixture(t, provider);
    replace({ revoked: true });
    await assert.rejects(startChannelOAuth(options), denied);
    assert.deepEqual(live.requests, []);
  });
  test(`${provider} rejects a different actor or tenant before exchange`, async (t) => {
    const { live, run, options } = await fixture(t, provider);
    for (const field of ["actorId", "tenantId"]) {
      options.scope = { ...options.scope, [field]: uuid(99) };
      await assert.rejects(run(), denied);
      options.scope = {
        ...options.scope,
        [field]: field === "actorId" ? actorId : tenantId,
      };
    }
    assert.equal(live.attempt.consumed, undefined);
    assert.deepEqual(live.requests, []);
    assert.deepEqual(live.writes, []);
  });
  test(`${provider} rejects provider account substitution before staging`, async (t) => {
    const { live, run } = await fixture(t, provider);
    live.linkedId = "999";
    await assert.rejects(run(), denied);
    assert.equal(live.attempt.consumed, true);
    assert.deepEqual(live.writes, []);
  });
  test(`${provider} cannot exchange after membership revocation during secret I/O`, async (t) => {
    const { live, run } = await fixture(t, provider);
    live.onSecret = () => {
      live.role = null;
    };
    await assert.rejects(run(), denied);
    assert.equal(live.attempt.consumed, true);
    assert.deepEqual(live.requests, []);
  });
  for (const where of ["onRequest", "onWrite", "onClaim", "afterPublish"]) {
    test(`${provider} rolls back on consent withdrawal at ${where}`, async (t) => {
      const { live, run, replace } = await fixture(t, provider);
      live[where] = () => replace({ revoked: true });
      await assert.rejects(run(), denied);
      assert.equal(live.published.length, where === "afterPublish" ? 1 : 0);
      assert.equal(live.attempt.consumed, true);
      assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
      if (where === "onRequest") assert.deepEqual(live.writes, []);
      else assert.equal(live.writes.length, 2);
    });
  }
  test(`${provider} aborts immediately when revoked inside publication`, async (t) => {
    const { live, run, replace } = await fixture(t, provider);
    live.onPublish = () => replace({ revoked: true });
    live.afterPublish = () => {
      live.advanced = true;
    };
    await assert.rejects(run(), denied);
    assert.equal(live.published.length, 1);
    assert.equal(live.advanced, undefined);
    assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
  });
  test(`${provider} rolls back a failed publication without replaying exchange`, async (t) => {
    const { live, run } = await fixture(t, provider);
    live.onPublish = () => {
      throw Error("synthetic-secret secret://fixture");
    };
    await assert.rejects(run(), denied);
    assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
    await assert.rejects(run(), denied);
    assert.equal(live.published.length, 1);
    assert.equal(live.requests.length, provider === "x" ? 2 : 3);
  });
}

test("X rejects a locked reference belonging to another tenant", async (t) => {
  const { live, run, refs } = await fixture(t, "x");
  live.substitute = { primary: refs.primary.replace(tenantId, uuid(99)) };
  await assert.rejects(run(), denied);
  assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(live.published, []);
});

test("TikTok rejects a substituted exchange claim", async (t) => {
  const { live, run, options } = await fixture(t, "tiktok");
  const { tiktok } = options.apps;
  options.apps.tiktok = ({ lifecycle, ...deps }) =>
    tiktok({
      ...deps,
      lifecycle: {
        ...lifecycle,
        acceptGrant: (account, grant) =>
          lifecycle.acceptGrant(account, grant, "forged"),
      },
    });
  await assert.rejects(run(), denied);
  assert.equal(live.requests.length, 3);
  assert.deepEqual(live.writes, []);
});

test("X cannot publish if its consumed proof was replaced during storage", async (t) => {
  const { live, run } = await fixture(t, "x");
  live.onWrite = () => {
    live.attempt.callbackHash = "c".repeat(64);
  };
  await assert.rejects(run(), denied);
  assert.equal(live.attempt.callbackHash, "c".repeat(64));
  assert.equal(live.writes.length, 2);
  assert.deepEqual(live.published, []);
});

test("TikTok cannot adopt a replacement approval with a different expiry", async (t) => {
  const { live, run, replace } = await fixture(t, "tiktok");
  live.onWrite = () => replace({ expiresAtMs: now + 900000 });
  await assert.rejects(run(), denied);
  assert.equal(live.writes.length, 2);
  assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
  assert.deepEqual(live.published, []);
});

test("An ambiguous exchange spends state without retry or diagnostic leaks", async (t) => {
  const { live, run } = await fixture(t, "x");
  live.onRequest = () => {
    throw Error("synthetic-token secret://fixture");
  };
  await assert.rejects(run(), denied);
  await assert.rejects(run(), denied);
  assert.equal(live.requests.length, 1);
  assert.deepEqual(live.writes, []);
});

test("X cannot commit after the access token expires during adoption", async (t) => {
  const { live, run, replace } = await fixture(t, "x");
  replace({ expiresAtMs: now + 7200000 });
  live.afterPublish = () => t.mock.timers.tick(3600000);
  await assert.rejects(run(), denied);
  assert.equal(live.published.length, 1);
  assert.match(live.attempt.callbackHash, /^[a-f0-9]{64}$/u);
});
