import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test, { after } from "node:test";
import ts from "typescript";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { MailboxOAuthController } from "../services/control-api/dist/mailbox-oauth.controller.js";
import { PortalWorkspaceController } from "../services/control-api/dist/portal-workspace.controller.js";

// Real portal routes, auth, bridge and controllers. Substitute the cookie jar,
// session store and I/O boundaries only.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "next/headers")
      return { url: "data:text/javascript,export const cookies = async () => ({get: () => ({value:'bridge'})})", shortCircuit: true };
    if (specifier === "./portal-session-store.ts")
      return {
        url: "data:text/javascript,export const loadStoredPortalSession = async id => globalThis.mailSessions[id]",
        shortCircuit: true,
      };
    if (specifier.startsWith(".") && !/\.[a-z]+$/u.test(specifier)) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
  load(url, context, next) {
    if (!url.endsWith("/lib/control-plane-data.ts")) return next(url, context);
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      }).outputText,
    };
  },
});
after(() => hooks.deregister());
const { POST } = await import("../app/api/mailbox-oauth/start/route.ts");
const { GET } = await import("../app/api/mailbox-oauth/[provider]/callback/route.ts");
const origin = "https://portal.example.test";
const control = "https://control.example.test";
const native = "https://native.example.test";
const now = Date.UTC(2026, 11, 1);
const tenantId = "10000000-0000-4000-8000-000000000001";
const userId = "20000000-0000-4000-8000-000000000001";
const instanceId = "30000000-0000-4000-8000-000000000001";
const revision = "40000000-0000-4000-8000-000000000001";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "synthetic" };
const google = "google_workspace";
const microsoft = "microsoft_365";

function fixture(t, provider = google) {
  t.mock.timers.enable({ apis: ["Date"], now });
  const env = {
    PORTAL_PUBLIC_ORIGIN: origin,
    PUBLIC_PORTAL_BASE_URL: origin,
    CONTROL_API_URL: control,
    PORTAL_COOKIE_SECURE: "true",
    PORTAL_DATA_BACKEND: "control-plane",
    OIDC_ISSUER: "https://identity.example.test",
    OIDC_AUDIENCE: "test",
    OIDC_PRIVILEGED_MFA_AMR_VALUES: "mfa",
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const principal = {
    tenantId,
    userId,
    role: "tenant_owner",
    subject: "operator",
    email: "admin@example.test",
    sessionId: "device",
    authenticatedAt: now / 1000,
    authenticationMethods: ["mfa"],
  };
  const session = { ...principal, csrfToken: "csrf", accessToken: "synthetic" };
  globalThis.mailSessions = { request: session, bridge: session };
  t.after(() => {
    delete globalThis.mailSessions;
  });
  const actor = {
    instance_id: instanceId,
    native_user_id: "12",
    revision: "7",
    membership_id: "50000000-0000-4000-8000-000000000001",
    version: "3",
    role: principal.role,
    base_url: native,
  };
  const mailboxId = "42",
    teamId = "17",
    email = "support@example.test";
  const mailbox = {
    id: mailboxId,
    version: "a".repeat(64),
    oauth_provider: provider,
    editable: false,
    inbound_credential_configured: false,
    outbound_credential_configured: false,
    config: { team_id: teamId, email },
  };
  const redirectUri = `${origin}/api/mailbox-oauth/${provider}/callback`;
  const directoryId = provider === google ? "example.test" : "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const accountId = provider === google ? "100000000000000000001" : "11111111-2222-3333-4444-555555555555";
  const clientId = provider === google ? "test.apps.googleusercontent.com" : "11111111-aaaa-bbbb-cccc-555555555555";
  const approval = {
    schema: 1,
    approved: true,
    revision,
    tenantId,
    instanceId,
    mailboxId,
    teamId,
    mailboxVersion: mailbox.version,
    provider,
    clientId,
    accountId,
    directoryId,
    redirectUri,
  };
  const f = {
    actor,
    principal,
    mailbox,
    approval,
    attempts: new Map(),
    requests: [],
    exchanges: [],
    audits: [],
    saves: [],
    slot: { grant_id: null, generation: null, slot_version: "60000000-0000-4000-8000-000000000001", connection_operation_days: 37 },
  };

  const database = {
    async rows(tenant, sql, params) {
      assert.equal(tenant, tenantId);
      if (sql.includes("native_membership_projections")) return [{ ...actor }];
      assert.match(sql, /retention_policies.*LEFT JOIN mailbox_oauth_grants/su);
      assert.deepEqual(params, [tenantId, instanceId, mailboxId, userId]);
      return [{ ...f.slot, membership_id: actor.membership_id, membership_version: actor.version }];
    },
    async withTenant(tenant, work) {
      assert.equal(tenant, tenantId);
      return work({
        async query(sql, values) {
          if (sql.includes("privileged_reauth_minutes")) return { rows: [{ privileged_reauth_minutes: 5 }] };
          if (sql.includes("native_membership_projections")) return { rows: [{ ...actor }] };
          if (sql.includes("lock_current_operator_principal")) return { rows: [{ current_role: actor.role }] };
          if (sql.includes("lock_current_working_zammad_instance")) return { rows: [{ working: true }] };
          if (sql.includes("INSERT INTO audit_events")) return f.audits.push(values);
          if (sql.includes("INSERT INTO mailbox_oauth_attempts")) {
            const [, , , digest, binding, issued_at, expires_at, sealed_state] = values;
            f.attempts.set(digest, { binding, issued_at, expires_at, sealed_state });
            return { rowCount: 1 };
          }
          if (sql.includes("SELECT sealed_state")) {
            const row = f.attempts.get(values[3]);
            return { rows: row?.sealed_state && row.binding.equals(values[4]) ? [row] : [] };
          }
          if (sql.includes("UPDATE mailbox_oauth_attempts")) {
            f.attempts.get(values[1]).sealed_state = null;
            return { rowCount: 1 };
          }
          if (sql.includes("UPDATE mailbox_oauth_slots")) {
            assert.deepEqual(values.slice(0, 3), [tenantId, instanceId, mailboxId]);
            f.beforeSlotUpdate?.();
            return { rowCount: Number(values[3] === f.slot.slot_version) };
          }
          if (sql.includes("DELETE FROM mailbox_oauth_grants")) {
            f.replacement = values;
            return { rowCount: Number(values[3] === f.slot.grant_id && values[4] === f.slot.generation) };
          }
          if (sql.includes("INSERT INTO mailbox_oauth_grants")) {
            f.saves.push(values);
            Object.assign(f.slot, { grant_id: values[4], generation: 1, slot_version: crypto.randomUUID() });
            return { rowCount: 1 };
          }
          throw new Error("Unexpected query");
        },
      });
    },
  };
  const workspace = new PortalWorkspaceController(database, {
    resolveCredentials: async () => ({ apiToken: "synthetic", jwtSecret: "synthetic" }),
  });
  const secrets = {
    resolveHmac: async (ref) => Buffer.alloc(32, ref.endsWith("/attempts") ? 2 : 3).toString("base64url"),
    resolveMailboxOAuthValue: async (input) => (input.mailboxId ? JSON.stringify(approval) : "test-client-secret"),
  };
  const controller = new MailboxOAuthController(database, secrets, workspace);
  const request = { principal, id: "test-request" };
  f.direct = (body) => controller.complete(request, body);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).startsWith(control)) {
      const body = JSON.parse(init.body);
      f.requests.push({ url, body });
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.headers.get("x-wasalx-tenant-id"), tenantId);
      const operation = String(url).split("/").at(-1);
      try {
        const result = await controller[operation](request, body);
        return Response.json(f.override ?? result);
      } catch (error) {
        return Response.json(error.getResponse(), { status: error.getStatus() });
      }
    }
    if (String(url).startsWith(native)) {
      const { operation } = JSON.parse(init.body);
      return Response.json(
        operation === "MAILBOX_SHOW" ? mailbox : { id: teamId, version: "b".repeat(64), can_manage: true, active: true },
      );
    }
    if (init.method === "GET") return Response.json({ keys: [jwk] });
    f.exchanges.push(init.body);
    f.duringExchange?.();
    const claims =
      provider === google
        ? { iss: "https://accounts.google.com", sub: accountId, hd: directoryId, email_verified: true }
        : {
            iss: `https://login.microsoftonline.com/${directoryId}/v2.0`,
            sub: "pairwise",
            oid: accountId,
            tid: directoryId,
            ver: "2.0",
          };
    const id_token = await new SignJWT({ ...claims, email, aud: clientId, nonce: f.nonce, iat: now / 1000, exp: now / 1000 + 3600 })
      .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
      .sign(privateKey);
    return Response.json({
      id_token,
      token_type: "Bearer",
      access_token: "test-access",
      refresh_token: "test-refresh",
      expires_in: 3600,
      scope:
        provider === google
          ? "https://mail.google.com/"
          : "https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
    });
  });

  const cookie = "__Host-wasalx_session=request";
  f.start = (headers = {}, body = { provider, mailboxId }) =>
    POST(
      new Request(origin + "/api/mailbox-oauth/start", {
        method: "POST",
        headers: { origin, "content-type": "application/json", "x-wasalx-csrf": "csrf", cookie, ...headers },
        body: JSON.stringify(body),
      }),
    );
  f.begin = async (cookies = cookie) => {
    const response = await f.start({ cookie: cookies });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/u);
    const result = await response.json();
    assert.deepEqual(Object.keys(result), ["url"]);
    const query = new URL(result.url).searchParams;
    assert.equal(query.get("redirect_uri"), redirectUri);
    const state = query.get("state");
    const setCookie = response.headers.get("set-cookie");
    assert.ok(setCookie.startsWith("__Host-wasalx_mailbox_oauth_" + state + "="));
    assert.match(setCookie, /Path=\/; Max-Age=300; Secure; HttpOnly; SameSite=Lax/u);
    assert.doesNotMatch(JSON.stringify([result, setCookie]), /support@|admin@|test-client-secret|test-access|test-refresh/u);
    return {
      state,
      nonce: query.get("nonce"),
      cookie: cookies + "; " + setCookie.split(";")[0],
      context: setCookie.split(";")[0].split("=")[1],
    };
  };
  f.finish = async (tx, expected, extra = "code=synthetic-code", route = provider) => {
    f.nonce = tx.nonce;
    const response = await GET(
      new Request(`${origin}/api/mailbox-oauth/${route}/callback?state=${tx.state}&${extra}`, { headers: { cookie: tx.cookie } }),
      { params: Promise.resolve({ provider: route }) },
    );
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), origin + "/app?view=settings&tab=mailboxes&mailboxOAuth=" + expected);
    assert.match(response.headers.get("cache-control"), /no-store/u);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(await response.text(), "");
    return response.headers.get("set-cookie");
  };
  return f;
}

for (const provider of [google, microsoft]) {
  test(`${provider} rejects a delayed first connection after another tab connects and disconnects`, async (t) => {
    const f = fixture(t, provider);
    const delayed = await f.begin();
    await f.finish(await f.begin(delayed.cookie), "authorized");
    Object.assign(f.slot, { grant_id: null, generation: null });
    await f.finish(delayed, "failed");
    assert.equal(f.exchanges.length, 1);
    assert.equal(f.saves.length, 1);
    assert.equal(f.slot.grant_id, null);
    assert.ok([...f.attempts.values()].every((row) => row.sealed_state === null));
    for (const hook of ["duringExchange", "beforeSlotUpdate"]) {
      f[hook] = () => { f.slot.slot_version = crypto.randomUUID(); };
      await f.finish(await f.begin(), "failed");
      assert.equal(f.saves.length, 1);
      delete f[hook];
    }
    assert.equal(f.exchanges.length, 3);
    await f.finish(await f.begin(), "authorized");
  });

  test(`${provider} refuses membership version changes during exchange even with unchanged native revision`, async (t) => {
    const f = fixture(t, provider);
    f.duringExchange = () => {
      f.actor.version = "4";
    };
    await f.finish(await f.begin(), "failed");
    assert.equal(f.exchanges.length, 1);
    assert.equal(f.saves.length, 0);
  });

  test(`${provider} completes only once and keeps simultaneous tabs isolated`, async (t) => {
    const f = fixture(t, provider);
    const first = await f.begin();
    const second = await f.begin(first.cookie);
    const clear = await f.finish(
      { ...first, cookie: second.cookie },
      "denied",
      "error=access_denied&error_description=private&mailboxId=999&next=https://foreign.example",
    );
    assert.ok(clear.includes(first.state) && !clear.includes(second.state) && clear.includes("Max-Age=0"));
    assert.deepEqual(f.requests.at(-1), {
      url: control + "/v1/mailbox-oauth/complete",
      body: { provider, state: first.state, context: first.context, denied: true },
    });
    await f.finish(first, "failed");
    assert.equal(f.exchanges.length, 0);
    f.slot.connection_operation_days = 79;
    await f.finish(second, "authorized", "code=synthetic-code&mailboxId=999&scope=private&redirect_uri=https://foreign.example");
    assert.deepEqual(f.requests.at(-1).body, { provider, state: second.state, context: second.context, code: "synthetic-code" });
    assert.equal(f.exchanges[0].get("redirect_uri"), f.approval.redirectUri);
    assert.equal(f.exchanges[0].get("code"), "synthetic-code");
    assert.equal(f.saves.length, 1);
    assert.deepEqual(f.saves[0].slice(0, 4), [tenantId, instanceId, "42", userId]);
    assert.equal(f.saves[0][8], 79);
    await f.finish(second, "failed");
    assert.equal(f.exchanges.length, 1);
    assert.doesNotMatch(JSON.stringify([f.audits, f.saves]), /synthetic-code|test-access|test-refresh|support@|test-client-secret/u);
    const replacement = await f.begin();
    const previous = f.slot.grant_id;
    await f.finish(replacement, "authorized");
    assert.deepEqual(f.replacement, [tenantId, instanceId, "42", previous, 1]);
  });
}

test("admission checks CSRF, session, role, MFA, strict mailbox selection, native transport and retention", async (t) => {
  const f = fixture(t);
  for (const headers of [{ origin: native }, { "x-wasalx-csrf": "" }, { "content-type": "text/plain" }])
    assert.equal((await f.start(headers)).status, 403);
  assert.equal((await f.start({ cookie: "" })).status, 401);
  assert.equal((await f.start({}, { mailboxId: "42", provider: google, redirect: native })).status, 400);
  globalThis.mailSessions.request.role = "agent";
  assert.equal((await f.start()).status, 403);
  globalThis.mailSessions.request.role = "tenant_owner";
  globalThis.mailSessions.bridge = { ...globalThis.mailSessions.request, tenantId: instanceId };
  assert.equal((await f.start()).status, 403);
  assert.deepEqual(f.requests, []);
  globalThis.mailSessions.bridge = globalThis.mailSessions.request;
  f.principal.authenticationMethods = [];
  const result = await f.start();
  assert.equal(result.status, 403);
  assert.deepEqual(await result.json(), { code: "REAUTHENTICATION_REQUIRED" });
  f.principal.authenticationMethods = ["mfa"];
  f.mailbox.inbound_credential_configured = true;
  assert.equal((await f.start()).status, 503);
  f.mailbox.inbound_credential_configured = false;
  f.slot.connection_operation_days = null;
  assert.equal((await f.start()).status, 503);
  assert.equal(f.attempts.size, 0);
});

test("state, context, provider, session and mailbox identity cannot be substituted", async (t) => {
  const f = fixture(t);
  const first = await f.begin(),
    other = await f.begin();
  await f.finish(first, "failed", "code=value", microsoft);
  const input = { context: first.context, state: first.state, code: "value", provider: google };
  for (const change of [
    { state: other.state },
    { provider: microsoft },
    { mailboxId: "999" },
    { context: other.context },
    { context: first.context.slice(0, -9) + "tampered0" },
  ])
    assert.deepEqual(await f.direct({ ...input, ...change }), { status: "failed" });
  const count = f.requests.length;
  for (const change of [{ state: other.state }, { state: first.state + "&state=" + other.state }, { cookie: "" }])
    await f.finish({ ...first, ...change }, "failed");
  await f.finish(first, "failed", "code=value", "unsupported");
  assert.equal(f.requests.length, count);
  for (const change of [{ sessionId: "other" }, { userId: instanceId }, { authenticationMethods: [] }]) {
    const old = { ...f.principal };
    Object.assign(f.principal, change);
    await f.finish(first, "failed");
    Object.assign(f.principal, old);
  }
  f.actor.version = "4";
  await f.finish(first, "failed");
  f.actor.version = "3";
  f.actor.revision = "8";
  await f.finish(other, "failed");
  assert.equal(f.exchanges.length, 0);
});

test("late callbacks cannot overwrite a new, replaced, refreshed or disconnected grant", async (t) => {
  const f = fixture(t);
  const pending = await f.begin();
  const first = { grant_id: revision, generation: 1 };
  Object.assign(f.slot, first);
  await f.finish(pending, "failed");
  for (const change of [{ grant_id: instanceId }, { generation: 2 }, { grant_id: null, generation: null }]) {
    Object.assign(f.slot, first);
    const tx = await f.begin();
    Object.assign(f.slot, change);
    await f.finish(tx, "failed");
    Object.assign(f.slot, first);
    await f.finish(tx, "failed");
  }
  assert.equal(f.exchanges.length, 0);
  f.duringExchange = () => {
    f.slot.generation++;
  };
  await f.finish(await f.begin(), "failed");
  assert.equal(f.exchanges.length, 1);
  f.duringExchange = () => {
    f.actor.revision = "8";
  };
  await f.finish(await f.begin(), "failed");
  assert.equal(f.exchanges.length, 2);
  assert.equal(f.saves.length, 0);
});

test("malformed responses consume once, expired state and unsafe redirects fail closed", async (t) => {
  const f = fixture(t);
  for (const query of ["code=a&code=b", "code=a&error=access_denied", "iss=other&code=a", "error=private"]) {
    const tx = await f.begin();
    await f.finish(tx, "failed", query);
    await f.finish(tx, "failed");
  }
  assert.equal(
    [...f.attempts.values()].every((row) => row.sealed_state === null),
    true,
  );
  const tx = await f.begin();
  f.override = { url: "https://foreign.example/?state=" + tx.state, context: tx.context };
  const response = await f.start();
  assert.equal(response.status, 502);
  assert.equal(response.headers.has("set-cookie"), false);
  t.mock.timers.tick(300_000);
  await f.finish(tx, "failed");
  assert.equal(f.exchanges.length, 0);
});
