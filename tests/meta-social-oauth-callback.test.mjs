import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { loadMetaSocialApps } from "../packages/core/dist/meta-social-apps.js";
import {
  metaSocialOAuthContext,
  resolveMetaSocialAppSecret,
  startMetaSocialOAuth as start,
  completeMetaSocialOAuth as complete,
} from "../services/control-api/dist/meta-social-oauth-callback.js";
import { reserveMetaSocialSetup } from "../services/control-api/dist/meta-social-setup.js";
import { deleteMetaSocialStages } from "../services/control-api/dist/secret-cleanup.service.js";
import { protocol } from "../services/control-api/dist/meta-social-oauth.config.js";
import { isMetaCredentialSecretReference } from "../services/control-api/dist/connection-secret-reference.js";

const now = 1800000000000;
const pageId = "23456789123456701";
const other = "23456789123456702";
const direct = {
  actorId: "30000000-0000-4000-8000-000000000003",
  tenantId: "10000000-0000-4000-8000-000000000001",
  connectionId: "20000000-0000-4000-8000-000000000002",
  expectedVersion: 3,
  appId: "12345678912345601",
  graphVersion: "v24.0",
  portalOrigin: "https://portal.example.invalid",
  callbackPath: "/oauth/meta/callback",
  provider: "instagram",
  authMode: "INSTAGRAM_LOGIN",
  accountId: "17840000000000001",
};
const linked = { ...direct, authMode: "PAGE_OAUTH", pageId };
const messenger = {
  ...direct,
  provider: "messenger",
  authMode: "PAGE_OAUTH",
  accountId: pageId,
};
const code = "synthetic-code+=/value";
const marker = "synthetic-private-detail";
const fail = async () => {
  throw new Error(marker + code);
};
const error = (stage) => ({ message: "META_SOCIAL_" + stage, name: "Error" });
const calls = [],
  replies = [];
beforeEach((t) => {
  t.mock.timers.enable({ apis: ["Date"], now });
  calls.length = replies.length = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (!next) return fail();
    return Response.json(next);
  });
});

function graph(context) {
  const scopes = protocol(context).scopes.split(",");
  const me = { id: "987654321", user_id: direct.accountId };
  if (context.authMode === "INSTAGRAM_LOGIN")
    return [
      { access_token: marker, permissions: scopes, user_id: me.id },
      { access_token: marker, token_type: "bearer", expires_in: 3600 },
      me,
      me,
      { data: [] },
      { success: true },
    ];
  const proof = { is_valid: true, app_id: context.appId, expires_at: 0 };
  const page = {
    id: pageId,
    instagram_business_account: { id: direct.accountId },
  };
  const pageProof = {
    data: {
      ...proof,
      type: "PAGE",
      profile_id: pageId,
      scopes: scopes.slice(1),
    },
  };
  return [
    { access_token: marker },
    { access_token: marker },
    { data: { ...proof, type: "USER", scopes } },
    {
      data: [
        { id: other },
        { ...page, tasks: ["MESSAGING", "MODERATE"], access_token: marker },
      ],
    },
    pageProof,
    page,
    pageProof,
    page,
    { data: [] },
    { success: true },
  ];
}

async function setup(context = direct) {
  const events = [];
  let issued,
    available = true,
    staged,
    claimed,
    activated;
  const reservation = {
    secrets: {
      appSecret: async () => marker,
      storeMetaCredential: async (ref, value) => {
        events.push("stage");
        staged = { ref, value };
      },
      resolveToken: async (ref) => {
        assert.equal(ref, staged.ref);
        assert.equal(claimed.secretReference, ref);
        events.push("resolve");
        return staged.value.accessToken;
      },
    },
    claim: async (binding) => {
      events.push("claim");
      claimed = binding;
      return true;
    },
    activate: async (binding, settings) => {
      events.push("activate");
      activated = { binding, settings };
      return true;
    },
    abort: async () => {
      events.push("abort");
    },
  };
  const deps = {
    issue: async (attempt) => {
      issued = attempt;
    },
    consume: async (attempt) => {
      events.push("consume");
      if (!available || attempt.stateHash !== issued.stateHash) return null;
      available = false;
      return issued.expiresAt;
    },
    reserve: async (attempt) => {
      assert(Object.isFrozen(attempt));
      assert.deepEqual({ ...attempt, expiresAt: issued.expiresAt }, issued);
      events.push("reserve");
      return reservation;
    },
  };
  const url = new URL(await start(context, deps));
  const state = url.searchParams.get("state");
  const query = new URLSearchParams({ state, code });
  return {
    deps,
    issued,
    url,
    query,
    events,
    reservation,
    result: () => ({ claimed, activated }),
  };
}

for (const context of [direct, linked, messenger]) {
  test(`${context.provider} ${context.authMode} activates only the selected account and strict settings`, async () => {
    const { deps, issued, url, query, events, result } = await setup(context);
    const { tenantId, connectionId, graphVersion, authMode, accountId } =
      context;
    const state = query.get("state");
    assert.match(state, /^[A-Za-z0-9_-]{43}$/u);
    assert(Object.isFrozen(issued));
    assert.match(issued.stateHash, /^[a-f0-9]{64}$/u);
    assert.deepEqual(issued, {
      ...context,
      stateHash: issued.stateHash,
      expiresAt: now + 600000,
    });
    assert.equal(
      url.searchParams.get("redirect_uri"),
      context.portalOrigin + context.callbackPath,
    );
    assert.equal(url.searchParams.get("scope"), protocol(context).scopes);
    replies.push(...graph(context));
    assert.equal(await complete(context, query, deps), undefined);
    assert.deepEqual(events, [
      "consume",
      "reserve",
      "stage",
      "claim",
      "resolve",
      "activate",
    ]);
    assert.equal(replies.length, 0);
    const { claimed, activated } = result();
    assert(Object.isFrozen(claimed) && Object.isFrozen(claimed.scopes));
    assert.equal(claimed.pageId, context === direct ? undefined : pageId);
    assert.equal(claimed.accountId, accountId);
    assert(
      isMetaCredentialSecretReference(
        claimed.secretReference,
        tenantId,
        connectionId,
      ),
    );
    assert.deepEqual(activated, {
      binding: claimed,
      settings: {
        tenantId,
        connectionId,
        graphVersion,
        authMode,
        accountId,
        secretRef: claimed.secretReference,
        ...(context === linked ? { pageId } : {}),
      },
    });
    assert(!JSON.stringify(activated).includes(marker));
    assert.equal(
      calls.at(-1).url.pathname,
      `/${graphVersion}/${context.pageId ?? accountId}/subscribed_apps`,
    );
    assert.equal(calls.at(-1).init.method, "POST");
    await assert.rejects(complete(context, query, deps), error("STATE"));
    assert.equal(calls.length, graph(context).length);
  });
}

test("subscription revalidation can shorten but never extend credential lifetime", async () => {
  for (const [initial, updated, expected] of [
    [0, 60, 60],
    [60, 90, 60],
    [90, 0, 90],
  ]) {
    const { query, deps, result } = await setup(linked);
    const rows = graph(linked);
    const expiry = (seconds) => seconds && now / 1000 + seconds;
    rows[4] = { data: { ...rows[4].data, expires_at: expiry(initial) } };
    rows[6].data.expires_at = expiry(updated);
    replies.push(...rows);
    await complete(linked, query, deps);
    assert.equal(result().activated.binding.expiresAt, expiry(expected));
  }
});

test("every trusted binding field is covered even with digest-only lookup", async () => {
  const { query, deps, events } = await setup(linked);
  const changes = [
    { actorId: direct.connectionId },
    { tenantId: direct.actorId },
    { connectionId: direct.tenantId },
    { expectedVersion: 4 },
    { appId: other },
    { graphVersion: "v25.0" },
    { portalOrigin: "https://other.example.invalid" },
    { callbackPath: "/different" },
    { pageId: other },
    { accountId: other },
    { ...direct },
    { ...messenger },
  ];
  for (const change of changes) {
    const context = change.authMode ? change : { ...linked, ...change };
    await assert.rejects(complete(context, query, deps), error("STATE"));
  }
  assert.deepEqual(
    events,
    changes.map(() => "consume"),
  );
  assert.equal(calls.length, 0);
});

test("invalid selection, version, principal and registration never issue state", async () => {
  let issued = 0;
  for (const context of [
    { ...direct, actorId: "" },
    { ...linked, pageId: undefined },
    { ...messenger, pageId },
    { ...direct, pageId },
    { ...direct, expectedVersion: 0 },
    { ...linked, accountId: "00000" },
    { ...direct, provider: "messenger" },
    { ...direct, callbackPath: "//other" },
  ])
    await assert.rejects(
      start(context, { issue: async () => issued++ }),
      /^Error: META_SOCIAL_(CONTEXT|CONFIG)$/u,
    );
  assert.equal(issued, 0);
  await assert.rejects(start(direct, { issue: fail }), error("STATE"));
});

test("reject ambiguous state before consume, burn unique state on denial or ambiguous success", async () => {
  const { query, deps, events } = await setup();
  for (const state of ["", "short", query.get("state")]) {
    const duplicate = new URLSearchParams(query);
    duplicate.append("state", state);
    await assert.rejects(complete(direct, duplicate, deps), error("STATE"));
  }
  await assert.rejects(
    complete(direct, new URLSearchParams({ code }), deps),
    error("STATE"),
  );
  assert.deepEqual(events, []);
  for (const extra of [
    "",
    "code=",
    "error=access_denied",
    "code=a&code=b",
    "code=a&error=",
    "code=a&error_reason=user_denied",
    "code=a&error_description=private",
    "code=a&pageId=12345",
  ]) {
    const current = await setup();
    const denied = new URLSearchParams(extra);
    denied.append("state", current.query.get("state"));
    await assert.rejects(
      complete(direct, denied, current.deps),
      error("CALLBACK"),
    );
    await assert.rejects(
      complete(direct, current.query, current.deps),
      error("STATE"),
    );
    assert.deepEqual(current.events, ["consume", "consume"]);
  }
  assert.equal(calls.length, 0);
});

test("expiry and failed consumption never reserve or exchange", async (t) => {
  const { query, deps, events, issued } = await setup();
  t.mock.timers.setTime(issued.expiresAt);
  await assert.rejects(complete(direct, query, deps), error("STATE"));
  for (const consume of [
    fail,
    async () => NaN,
    async () => issued.expiresAt + 600001,
  ]) {
    await assert.rejects(
      complete(direct, query, { ...deps, consume }),
      error("STATE"),
    );
  }
  assert.deepEqual(events, ["consume"]);
  assert.equal(calls.length, 0);
});

test("concurrent callbacks exchange once using the initial context and query", async () => {
  const context = { ...messenger };
  const { query, deps, events } = await setup(context);
  replies.push(...graph(context));
  const first = complete(context, query, deps);
  const second = complete(context, query, deps);
  context.accountId = other;
  query.set("code", marker);
  await Promise.all([first, assert.rejects(second, error("STATE"))]);
  assert.equal(calls[0].url.searchParams.get("code"), code);
  assert.equal(calls.length, graph(messenger).length);
  assert.deepEqual(events, [
    "consume",
    "consume",
    "reserve",
    "stage",
    "claim",
    "resolve",
    "activate",
  ]);
});

for (const context of [direct, linked, messenger]) {
  const mode = context.provider + " " + context.authMode;
  // Deliberately unrelated to the default stage lifetime or the OAuth TTL.
  const cutoff = now + 123_456;

  function fixture() {
    const { tenantId, actorId, provider, connectionId, expectedVersion } = context;
    const receipt = {
      tenantId,
      actorId,
      connectionId,
      provider,
      channelType: provider.toUpperCase(),
      state: "PROVISIONING",
      version: expectedVersion + 1,
    };
    const events = [];
    let inTransaction = false,
      reference;
    const client = {
      async query(sql, params) {
        assert(inTransaction);
        assert(!JSON.stringify(params).includes(marker));
        if (sql.includes("lock_current_operator_principal"))
          return { rows: [{ role: "tenant_owner", id: actorId }] };
        if (sql.includes("FROM tenant_memberships")) return { rows: [{ id: actorId }] };
        if (sql.includes("privileged_reauth_minutes")) return { rows: [{ privileged_reauth_minutes: 5 }] };
        if (sql.includes("FOR SHARE OF t,a"))
          return { rows: [{ channel_id: "channel", adapter_id: "adapter" }] };
        if (sql.includes("INSERT INTO meta_social_setups")) {
          events.push("stage");
          reference = params[4];
          return { rowCount: 1, rows: [{ write_before: new Date(cutoff) }] };
        }
        if (sql.includes("SET phase='CLAIMED'")) events.push("claim");
        if (sql.includes("SET phase=$7")) events.push(params[6]);
        if (sql.includes("SET phase='ADOPTED'")) events.push("adopt");
        return { rowCount: 1 };
      },
    };
    const services = {
      actor: {
        tenantId,
        userId: actorId,
        role: "tenant_owner",
        authenticationMethods: ["mfa"],
        authenticatedAt: now / 1000,
      },
      db: {
        async withTenant(tenant, work) {
          assert.equal(tenant, tenantId);
          inTransaction = true;
          try {
            return await work(client);
          } finally {
            inTransaction = false;
          }
        },
      },
      appSecret: async (app) => {
        assert(!inTransaction);
        assert.equal(app, context.appId);
        return marker;
      },
      provisioning: {
        async storeMessagingCredential(ref, value, writeBefore) {
          assert(!inTransaction);
          assert.equal(ref, reference);
          assert.deepEqual(value, { accessToken: marker });
          assert.equal(writeBefore, new Date(cutoff).toISOString());
          events.push("store");
        },
      },
      credentials: {
        async resolveAccessToken(ref, scope) {
          assert(!inTransaction);
          assert.equal(ref, reference);
          assert.deepEqual(scope, { tenantId, connectionId });
          events.push("resolve");
          return marker;
        },
      },
      async activate(tx, locked, binding, settings) {
        assert(inTransaction);
        assert.equal(tx, client);
        assert.deepEqual(locked, receipt);
        assert.equal(binding.secretReference, reference);
        assert.equal(settings.secretRef, reference);
        events.push("activate");
        return true;
      },
    };
    return { services, receipt, events };
  }

  test(mode + " fences callback writes and subscription reads outside SQL", async () => {
    const { query, deps } = await setup(context);
    const { services, receipt, events } = fixture();
    const { tenantId, connectionId } = context;
    for (const field of Object.keys(receipt))
      assert.throws(
        () =>
          reserveMetaSocialSetup(services, context, {
            ...receipt,
            [field]: null,
          }),
        /META_SOCIAL_SETUP/,
      );
    if (context === linked) {
      for (const lost of [1, 2]) {
        const trial = await setup(context);
        replies.push(...graph(context).slice(0, -lost));
        await assert.rejects(
          complete(context, trial.query, {
            ...trial.deps,
            reserve: async (attempt) => reserveMetaSocialSetup(services, attempt, receipt),
          }),
          error("SUBSCRIPTION"),
        );
        // A failed read is safe to abort. A lost POST reply retains its writer.
        assert.deepEqual(events.splice(0), [
          "stage",
          "store",
          "claim",
          "resolve",
          ...(lost === 1 ? ["WRITING"] : []),
        ]);
      }
    }
    replies.push(...graph(context));
    await complete(context, query, {
      ...deps,
      async reserve(attempt) {
        const reservation = reserveMetaSocialSetup(services, attempt, receipt);
        await assert.rejects(
          reservation.secrets.storeMetaCredential(
            `secret://${tenantId}/connections/${connectionId}/meta`,
            {},
          ),
        );
        return {
          ...reservation,
          async claim(binding) {
            for (const field of ["provider", "appId", "authMode", "accountId", "pageId", "secretReference"])
              assert.equal(await reservation.claim({ ...binding, [field]: "wrong" }), false);
            return reservation.claim(binding);
          },
        };
      },
    });
    assert.deepEqual(events, [
      "stage",
      "store",
      "claim",
      "resolve",
      ...(context === direct ? [] : ["WRITING", "CLAIMED"]),
      "activate",
      "adopt",
    ]);
  });

  for (const [failure, message, expected] of [
    ["commit failure", "commit failed", ["stage"]],
    ["expiry before dispatch", "META_SOCIAL_SETUP", ["stage", "commit"]],
    ["late delivery", "expired", ["stage", "commit", "store"]],
    ["lost acknowledgement", "lost ack", ["stage", "commit", "store", "persist"]],
  ]) {
    test(mode + " fences the credential write on " + failure, async (t) => {
      const { services, receipt, events } = fixture();
      const { tenantId, connectionId } = context;
      const ref = `secret://${tenantId}/connections/${connectionId}/meta/rotations/${"b".repeat(64)}`;
      const { withTenant } = services.db;
      services.db.withTenant = async (...args) => {
        const result = await withTenant(...args);
        if (failure === "commit failure") throw new Error("commit failed");
        events.push("commit");
        if (failure === "expiry before dispatch") t.mock.timers.setTime(cutoff);
        return result;
      };
      const { storeMessagingCredential } = services.provisioning;
      services.provisioning.storeMessagingCredential = async (path, value, deadline) => {
        await storeMessagingCredential(path, value, deadline);
        // A request already in flight reaches the sidecar after cleanup.
        if (failure === "late delivery") t.mock.timers.setTime(cutoff + 60_000);
        if (Date.now() >= Date.parse(deadline)) throw new Error("expired");
        events.push("persist");
        throw new Error("lost ack");
      };
      services.provisioning.storeMetaCredential = async () => events.push("legacy");
      const reservation = reserveMetaSocialSetup(services, context, receipt);
      const store = () =>
        reservation.secrets.storeMetaCredential(ref, { accessToken: marker });
      await assert.rejects(store(), { message });
      await reservation.abort();
      await assert.rejects(store(), /META_SOCIAL_SETUP/);
      await assert.rejects(
        reservation.secrets.resolveToken(ref),
        /META_SOCIAL_SETUP/,
      );
      assert.deepEqual(events, expected);
    });
  }
}

test("cleanup retries unacknowledged deletes and refuses unrelated references", async () => {
  const { tenantId, connectionId } = direct;
  const base = `secret://${tenantId}/connections/${connectionId}/meta`;
  const row = {
    id: "stage",
    tenant_id: tenantId,
    connection_id: connectionId,
    secret_reference: base,
  };
  const events = [];
  let held = true;
  const repository = {
    claimMetaSocialCleanup: async () => [row],
    withMetaSocialCleanup: async ({ id }, remove) => {
      if (held) return;
      await remove();
      events.push(id);
    },
  };
  const run = () =>
    deleteMetaSocialStages(repository, {
      async deleteSecret(ref) {
        events.push(ref);
        if (events.length === 1) throw new Error("lost");
      },
    });
  await assert.rejects(run(), /REFERENCE/);
  row.secret_reference = base + "/rotations/" + "b".repeat(64);
  await run();
  assert.deepEqual(events, []);
  held = false;
  await assert.rejects(run(), /lost/);
  await run();
  assert.deepEqual(events, [row.secret_reference, row.secret_reference, "stage"]);
});

test("missing scope, unknown Page and wrong Instagram account cannot stage or subscribe", async () => {
  for (const context of [direct, linked, messenger]) {
    for (const missingScope of [true, false]) {
      const { query, deps, events } = await setup(context);
      const rows = graph(context);
      if (context === direct) {
        if (missingScope) rows[0].permissions.pop();
        else rows[2].user_id = other;
      } else if (missingScope) rows[2].data.scopes.pop();
      else if (context === linked)
        rows[3].data[1].instagram_business_account.id = other;
      else rows[3].data.pop();
      replies.push(...rows);
      await assert.rejects(complete(context, query, deps), error("EXCHANGE"));
      assert.deepEqual(events, ["consume", "reserve", "abort"]);
      replies.length = 0;
    }
  }
});

test("account change after staging stops subscription and aborts the reservation", async () => {
  const { query, deps, events } = await setup(linked);
  const rows = graph(linked);
  rows[7] = { id: pageId, instagram_business_account: { id: other } };
  replies.push(...rows);
  await assert.rejects(complete(linked, query, deps), error("SUBSCRIPTION"));
  assert.deepEqual(events, [
    "consume",
    "reserve",
    "stage",
    "claim",
    "resolve",
    "abort",
  ]);
  assert.equal(calls.length, 8);
});

test("fail closed and redact reservation, staging, ownership, subscription, activation and cleanup failures", async () => {
  for (const stage of [
    "RESERVATION",
    "EXCHANGE",
    "CLAIM",
    "SUBSCRIPTION",
    "ACTIVATION",
    "CLEANUP",
  ]) {
    const { query, deps, events, reservation } = await setup();
    const rows = graph(direct);
    if (stage === "RESERVATION") deps.reserve = fail;
    if (stage === "EXCHANGE") reservation.secrets.storeMetaCredential = fail;
    if (stage === "CLAIM") reservation.claim = async () => false;
    if (stage === "SUBSCRIPTION") rows.at(-1).success = false;
    if (stage === "ACTIVATION") reservation.activate = async () => false;
    if (stage === "CLEANUP") {
      reservation.activate = fail;
      reservation.abort = fail;
    }
    replies.push(...rows);
    await assert.rejects(complete(direct, query, deps), error(stage));
    assert.equal(events.includes("activate"), false);
    if (stage === "RESERVATION") assert.deepEqual(events, ["consume"]);
    else if (stage !== "CLEANUP") assert.equal(events.at(-1), "abort");
    if (stage === "CLAIM") assert.equal(calls.length, 3);
    await assert.rejects(complete(direct, query, deps), error("STATE"));
    calls.length = replies.length = 0;
  }
});

test("registered OAuth starts and exchanges with the current server app only", async () => {
  const path = new URL("./fixtures/meta-social-apps.json", import.meta.url);
  for (const { provider, authMode, accountId, pageId } of [
    direct,
    linked,
    messenger,
  ]) {
    calls.length = 0;
    const target = {
      provider,
      authMode,
      accountId,
      ...(pageId ? { pageId } : {}),
    };
    const authorized = { ...direct, provider };
    const context = metaSocialOAuthContext(
      loadMetaSocialApps(path),
      authorized,
      target,
    );
    const { url, query, deps, reservation, issued, events, result } =
      await setup(context);
    const login = authMode === "INSTAGRAM_LOGIN";
    const appId = login ? direct.appId : "12345678912345602";
    const redirect =
      direct.portalOrigin +
      (login ? "/oauth/instagram/callback" : direct.callbackPath);
    assert.equal(url.searchParams.get("client_id"), appId);
    assert.equal(url.searchParams.get("redirect_uri"), redirect);
    assert.equal(context.graphVersion, login ? "v24.0" : "v25.0");
    assert(!JSON.stringify(issued).includes("secret://"));
    const apps = loadMetaSocialApps(path);
    const callback = metaSocialOAuthContext(apps, authorized, target);
    const reads = [];
    reservation.secrets.appSecret = () =>
      resolveMetaSocialAppSecret(apps, callback, {
        async resolveHmac(ref, owner) {
          assert.deepEqual(events.slice(0, 2), ["consume", "reserve"]);
          assert.deepEqual(owner, { kind: "exact", expectedReference: ref });
          reads.push(ref);
          return marker;
        },
      });
    await assert.rejects(
      complete({ ...callback, graphVersion: "v26.0" }, query, deps),
      error("STATE"),
    );
    assert.deepEqual(reads, []);
    assert.deepEqual(events.splice(0), ["consume"]);
    replies.push(...graph(context));
    await complete(callback, query, deps);
    const params = login ? calls[0].init.body : calls[0].url.searchParams;
    assert.equal(params.get("client_id"), appId);
    assert.equal(params.get("client_secret"), marker);
    assert.equal(params.get("redirect_uri"), redirect);
    assert.deepEqual(
      reads,
      Array(login ? 1 : 2).fill(
        `secret://platform/meta-social/${appId}/app-secret`,
      ),
    );
    assert.equal(result().activated.binding.accountId, accountId);
    assert.equal(
      result().activated.binding.pageId,
      provider === "messenger" ? accountId : pageId,
    );
  }
});
