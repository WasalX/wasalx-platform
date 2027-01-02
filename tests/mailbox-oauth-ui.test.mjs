import assert from "node:assert/strict";
import test from "node:test";
import {
  availableMailboxProviders,
  mailboxEnrollment,
  mailboxProvider,
} from "../lib/mailbox-contract.ts";
import {
  authorizationUrl,
  mailboxOAuthMessages,
  mailboxReturn,
  mailboxStepUp,
  startMailboxOAuth,
} from "../app/email-setup/oauth.ts";
import { getWorkspaceMessages } from "../lib/i18n/messages/workspace.ts";
import { canAccessSettingsTab } from "../app/places.ts";

const google = "google_workspace";
const microsoft = "microsoft_365";
const origin = "https://portal.example.invalid";
const state = "s".repeat(43);
const directory = "12345678-1234-1234-1234-123456789abc";
const endpoints = {
  [google]: "https://accounts.google.com/o/oauth2/v2/auth",
  [microsoft]: `https://login.microsoftonline.com/${directory}/oauth2/v2.0/authorize`,
};
const urlFor = (provider) =>
  endpoints[provider] +
  "?" +
  new URLSearchParams({
    state,
    redirect_uri: `${origin}/api/mailbox-oauth/${provider}/callback`,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: "a".repeat(43),
  });
const row = {
  id: "15",
  editable: false,
  oauth_provider: google,
  inbound_credential_configured: false,
  outbound_credential_configured: false,
};

test("provider capabilities fail closed and signup projects only the draft identity", () => {
  for (const value of [
    undefined,
    null,
    true,
    google,
    [google, google],
    [google, "other"],
    [{}],
  ])
    assert.deepEqual(availableMailboxProviders(value), []);
  assert.deepEqual(availableMailboxProviders([microsoft]), [microsoft]);
  assert.deepEqual(availableMailboxProviders([microsoft, google]), [
    google,
    microsoft,
  ]);
  const identity = {
    email: "desk@example.invalid",
    name: "Help",
    team_id: "8",
  };
  for (const provider of [google, microsoft]) {
    const config = {
      ...identity,
      inbound: { host: "imap.example.invalid" },
      outbound: {},
      credentials: {},
    };
    assert.deepEqual(mailboxEnrollment(config, provider), {
      config: { ...identity, oauth_provider: provider },
    });
    assert.equal(
      mailboxProvider({ ...row, oauth_provider: provider }),
      provider,
    );
  }
  for (const change of [
    { editable: true },
    { oauth_provider: undefined },
    { oauth_provider: "unknown" },
    { id: 15 },
    { id: "01" },
    { id: "1".repeat(17) },
    { inbound_credential_configured: true },
    { outbound_credential_configured: undefined },
  ])
    assert.equal(mailboxProvider({ ...row, ...change }), null);
});

test("only the matching canonical HTTPS provider endpoint and same-portal callback are navigable", () => {
  for (const provider of [google, microsoft]) {
    const url = urlFor(provider);
    assert.equal(authorizationUrl({ url }, provider, origin), url);
    for (const value of [
      null,
      {},
      { url, context: "unexpected" },
      { url: 42 },
      { url: urlFor(provider === google ? microsoft : google) },
      ...[
        url.replace("https:", "http:"),
        url.replace(".com/", ".com.example.invalid/"),
        url.replace("https://", "https://user@"),
        url.replace(".com/", ".com:443/"),
        url.replace("?", "/../auth?"),
        url.replace("?", "/?"),
        url + "#fragment",
        url.replace(state, "invalid"),
        url + "&state=" + state,
        url + "&redirect_uri=extra",
        url.replace("portal.example", "other.example"),
        url + "&access_token=unexpected",
        url + "&code_verifier=unexpected",
        url + "&x=" + "x".repeat(4096),
      ].map((url) => ({ url })),
    ])
      assert.equal(authorizationUrl(value, provider, origin), null);
  }
  assert.equal(
    authorizationUrl(
      { url: urlFor(microsoft).replace(directory, "common") },
      microsoft,
      origin,
    ),
    null,
  );
});

test("start posts only the verified target with CSRF and keeps MFA separate from provider errors", async (t) => {
  const headers = {
    "content-type": "application/json",
    "x-wasalx-csrf": "synthetic",
  };
  const signal = new AbortController().signal;
  const start = (
    target = row,
    providers = [google],
    mutationHeaders = headers,
  ) => startMailboxOAuth(target, providers, mutationHeaders, origin, signal);
  const fetch = t.mock.method(globalThis, "fetch", async (path, init) => {
    assert.equal(path, "/api/mailbox-oauth/start");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.deepEqual(init.headers, headers);
    assert.deepEqual(JSON.parse(init.body), {
      provider: google,
      mailboxId: "15",
    });
    return Response.json({ url: urlFor(google) });
  });
  assert.equal(await start(row, []), null);
  assert.equal(await start(row, [google], {}), null);
  assert.equal(await start({ ...row, editable: true }), null);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await start(), urlFor(google));
  for (const [status, code] of [
    [403, "REAUTHENTICATION_REQUIRED"],
    [403, "FORBIDDEN"],
    [503, "REAUTHENTICATION_REQUIRED"],
  ]) {
    fetch.mock.mockImplementationOnce(async () =>
      Response.json({ code, error: "must stay private" }, { status }),
    );
    await assert.rejects(
      start(),
      (e) =>
        e.status === status &&
        !e.message.includes("private") &&
        e.code ===
          (status === 403 && code === "REAUTHENTICATION_REQUIRED"
            ? code
            : undefined),
    );
  }
  fetch.mock.mockImplementationOnce(async () => new Response("not JSON"));
  assert.equal(await start(), null);
});

test("step-up returns to the writable Email tab and only unambiguous callback states produce notices", () => {
  const link = new URL(mailboxStepUp, origin);
  assert.equal(link.pathname, "/auth/login");
  assert.equal(link.searchParams.get("step_up"), "privileged");
  const path = link.searchParams.get("return_to");
  assert.equal(path, "/app?view=settings&tab=mailboxes");
  assert.equal(canAccessSettingsTab("mailboxes", "tenant_owner", false), true);
  assert.equal(canAccessSettingsTab("mailboxes", "tenant_admin", false), false);
  for (const status of ["authorized", "denied", "failed"])
    assert.equal(
      mailboxReturn(new URL(path + "&mailboxOAuth=" + status, origin)),
      status,
    );
  for (const suffix of [
    "",
    "&mailboxOAuth=other",
    "&mailboxOAuth=authorized&mailboxOAuth=failed",
    "&tab=general&mailboxOAuth=authorized",
  ])
    assert.equal(mailboxReturn(new URL(path + suffix, origin)), null);
  assert.equal(
    mailboxReturn(
      new URL("/app?view=settings&tab=general&mailboxOAuth=authorized", origin),
    ),
    null,
  );
});

test("mailbox authorization labels stay in the lazy Email feature in both locales", () => {
  const { en, ar } = mailboxOAuthMessages;
  assert.deepEqual(Object.keys(ar).sort(), Object.keys(en).sort());
  for (const locale of ["en", "ar"]) {
    const labels = mailboxOAuthMessages[locale];
    const firstLoad = getWorkspaceMessages(locale);
    for (const [name, text] of Object.entries(labels)) {
      assert.ok(text.trim());
      assert.equal(Object.hasOwn(firstLoad, `emailSetup.${name}`), false);
    }
    assert.equal(labels[google], "Google Workspace");
    assert.equal(labels[microsoft], "Microsoft 365");
  }
  assert.match(ar.authorize, /\p{Script=Arabic}/u);
  assert.notEqual(ar.authorize, en.authorize);
});
