import { adminBaseUrl, adminRequest, findUsers, login, readJson, required } from "./admin-rest.mjs";

const readUsername = (name, fallback) => {
  const value = (process.env[name] ?? fallback).trim().toLowerCase();
  if (!value) throw new Error(`${name} is required`);
  return value;
};
const qualificationOwnerUsernameEnv = "WASALX_QUALIFICATION_OWNER_USERNAME";
const isolationOwnerUsernameEnv = "WASALX_ISOLATION_OWNER_USERNAME";
const platformOperatorUsernameEnv = "WASALX_PLATFORM_OPERATOR_USERNAME";
const qualificationOwnerUsername = readUsername(qualificationOwnerUsernameEnv, "example.owner");
const isolationOwnerUsername = readUsername(isolationOwnerUsernameEnv, "example.isolation");
const platformOperatorUsername = readUsername(platformOperatorUsernameEnv, "example.platform");
const mode = process.env.WASALX_KEYCLOAK_BOOTSTRAP_MODE ?? "reconcile";
if (mode !== "reconcile" && mode !== "preserve-existing") {
  throw new Error("WASALX_KEYCLOAK_BOOTSTRAP_MODE must be reconcile or preserve-existing");
}
const adminUsername = required("KEYCLOAK_ADMIN");
const adminPassword = required("KEYCLOAK_ADMIN_PASSWORD");
const qualificationOwnerEmail = (process.env.WASALX_QUALIFICATION_OWNER_EMAIL ?? "").trim();
const isolationOwnerEmail = (process.env.WASALX_ISOLATION_OWNER_EMAIL ?? "").trim();
const baseUrl = adminBaseUrl();
const portalClientId = "wasalx-portal";
const qualificationZammadClientId = "wasalx-00000000000040008000000000000001";
const platformClientId = "wasalx-platform-portal";
const provisionerClientId = "wasalx-account-provisioner";
const provisionerSecret = process.env.WASALX_IDENTITY_PROVISIONER_SECRET ?? "";
if (provisionerSecret && !/^[\x21-\x7e]{32,256}$/u.test(provisionerSecret)) {
  throw new Error("WASALX_IDENTITY_PROVISIONER_SECRET must be 32 to 256 printable characters");
}

class BootstrapLookupError extends Error {}

async function findUser(token, realm, username) {
  stage = `${realm} user lookup`;
  const users = await findUsers(baseUrl, token, realm, { username });
  if (!Array.isArray(users) || users.length !== 1 || typeof users[0]?.id !== "string") {
    throw new Error(`Keycloak user lookup was not unique for ${realm}`);
  }
  return users[0];
}

class UsernameMismatchError extends Error {}

async function lookupUserForReconciliation(token, realm, desired, usernameEnv) {
  stage = `${realm} user lookup`;
  let existing;
  if (desired.id) {
    const lookup = await adminRequest(baseUrl, token, realm, `/users/${encodeURIComponent(desired.id)}`);
    if (lookup.status === 404) throw new BootstrapLookupError(`Keycloak seeded user is missing for ${realm}`);
    if (!lookup.ok) throw new Error(`Keycloak user lookup failed for ${realm}`);
    existing = await readJson(lookup);
  } else {
    for (const filter of [{ email: desired.email }, { username: desired.username }]) {
      const matches = await findUsers(baseUrl, token, realm, filter);
      if (!Array.isArray(matches)) throw new BootstrapLookupError(`Keycloak user lookup returned invalid data for ${realm}`);
      if (matches.length > 1) throw new BootstrapLookupError(`Keycloak user lookup was ambiguous for ${realm}`);
      if (matches.length === 1) {
        existing = matches[0];
        break;
      }
    }
    if (existing === undefined) return undefined;
  }
  if (existing?.username !== desired.username) {
    throw new UsernameMismatchError(`Keycloak existing user has a different username in ${realm}. Set ${usernameEnv} to its current username.`);
  }
  if (typeof existing.id !== "string" || !existing.id || (desired.id && existing.id !== desired.id)) {
    throw new BootstrapLookupError(`Keycloak user lookup returned an invalid ID for ${realm}`);
  }
  return existing.id;
}

async function reconcileUser(token, realm, desired, existingId) {
  stage = `${realm} user reconciliation`;
  const exists = typeof existingId === "string";
  const payload = { ...desired };
  if (exists) {
    delete payload.username;
    delete payload.requiredActions;
  }
  const response = await fetch(
    exists
      ? `${baseUrl}/admin/realms/${encodeURIComponent(realm)}/users/${encodeURIComponent(existingId)}`
      : `${baseUrl}/admin/realms/${encodeURIComponent(realm)}/users`,
    {
      method: exists ? "PUT" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status !== (exists ? 204 : 201)) throw new Error(`Keycloak user reconciliation failed for ${realm}`);
}

async function resetPassword(token, realm, username, password) {
  const user = await findUser(token, realm, username);
  stage = `${realm} password reconciliation`;
  const response = await fetch(
    `${baseUrl}/admin/realms/${encodeURIComponent(realm)}/users/${encodeURIComponent(user.id)}/reset-password`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ type: "password", value: password, temporary: false }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (response.status !== 204) throw new Error(`Keycloak password reconciliation failed for ${realm}`);
}

async function reconcileTotpEnrollment(token, realm, username) {
  const user = await findUser(token, realm, username);
  stage = `${realm} OTP credential lookup`;
  const credentialsResponse = await fetch(
    `${baseUrl}/admin/realms/${encodeURIComponent(realm)}/users/${encodeURIComponent(user.id)}/credentials`,
    {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (!credentialsResponse.ok) throw new Error(`Keycloak OTP credential lookup failed for ${realm}`);
  const credentials = await readJson(credentialsResponse);
  if (!Array.isArray(credentials)) throw new Error(`Keycloak OTP credential lookup was invalid for ${realm}`);

  const hasOtp = credentials.some(credential => credential?.type === "otp");
  const requiredActions = new Set(
    Array.isArray(user.requiredActions)
      ? user.requiredActions.filter(action => typeof action === "string")
      : [],
  );
  if (hasOtp) requiredActions.delete("CONFIGURE_TOTP");
  else requiredActions.add("CONFIGURE_TOTP");
  const desired = [...requiredActions];
  if (JSON.stringify(desired) === JSON.stringify(user.requiredActions ?? [])) return;

  stage = `${realm} OTP enrollment reconciliation`;
  const updateResponse = await fetch(
    `${baseUrl}/admin/realms/${encodeURIComponent(realm)}/users/${encodeURIComponent(user.id)}`,
    {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ requiredActions: desired }),
      signal: AbortSignal.timeout(10_000),
    },
  );
  if (updateResponse.status !== 204) throw new Error(`Keycloak OTP enrollment reconciliation failed for ${realm}`);
}

async function reconcileRealmPresentation(token, realm, { smtp, smtpConfigured, passwordResetEnabled }) {
  stage = `${realm} presentation reconciliation`;
  const realmSmtpEnabled = realm === "wasalx" && smtpConfigured;
  const response = await fetch(`${baseUrl}/admin/realms/${encodeURIComponent(realm)}`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      realm,
      loginTheme: "wasalx",
      internationalizationEnabled: true,
      supportedLocales: ["en", "ar"],
      defaultLocale: "en",
      resetPasswordAllowed: realmSmtpEnabled && passwordResetEnabled,
      eventsEnabled: true,
      enabledEventTypes: [
        "LOGIN", "LOGIN_ERROR", "LOGOUT", "LOGOUT_ERROR", "RESET_PASSWORD", "RESET_PASSWORD_ERROR",
        "SEND_RESET_PASSWORD", "SEND_RESET_PASSWORD_ERROR", "UPDATE_PASSWORD", "UPDATE_PASSWORD_ERROR",
        "CODE_TO_TOKEN", "CODE_TO_TOKEN_ERROR", "REFRESH_TOKEN", "REFRESH_TOKEN_ERROR",
        "UPDATE_TOTP", "UPDATE_TOTP_ERROR", "REMOVE_TOTP", "REMOVE_TOTP_ERROR",
      ],
      eventsExpiration: 2_592_000,
      smtpServer: realmSmtpEnabled ? { ...smtp, auth: "true", starttls: "true", ssl: "false" } : {},
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status !== 204) throw new Error(`Keycloak presentation reconciliation failed for ${realm}`);
}

async function lookupClient(token, realm, clientId) {
  stage = `${realm} client lookup`;
  const query = new URLSearchParams({ clientId, max: "2" });
  const lookup = await adminRequest(baseUrl, token, realm, `/clients?${query}`);
  if (!lookup.ok) throw new Error(`Keycloak client lookup failed for ${realm}`);
  const matches = await readJson(lookup);
  if (!Array.isArray(matches)) throw new BootstrapLookupError(`Keycloak client lookup returned invalid data for ${realm}`);
  if (matches.length > 1) throw new BootstrapLookupError(`Keycloak client lookup was ambiguous for ${realm}`);
  if (matches.length === 0) return undefined;
  const [client] = matches;
  if (client?.clientId !== clientId || typeof client.id !== "string" || !client.id) {
    throw new BootstrapLookupError(`Keycloak client lookup returned an unexpected client for ${realm}`);
  }
  return client.id;
}

async function reconcileClient(token, realm, desired, existingId) {
  stage = `${realm} client reconciliation`;
  const response = await adminRequest(
    baseUrl, token, realm,
    existingId ? `/clients/${encodeURIComponent(existingId)}` : "/clients",
    existingId ? "PUT" : "POST",
    existingId ? { ...desired, id: existingId } : desired,
  );
  if (response.status !== (existingId ? 204 : 201)) throw new Error(`Keycloak client reconciliation failed for ${realm}`);
}

function readClientOrigins() {
  const publicOrigin = (name, fallback) => {
    let url;
    try {
      url = new URL(process.env[name] ?? fallback);
    } catch {
      throw new Error(`${name} is invalid`);
    }
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1"))) throw new Error(`${name} is invalid`);
    return url.origin;
  };
  const portalOrigin = publicOrigin("WASALX_PORTAL_PUBLIC_ORIGIN", "http://127.0.0.1:3000");
  // Local full shares the existing edge network; browser loopback is not the IdP host.
  const portalBackchannelOrigin = new URL(portalOrigin).hostname === "127.0.0.1" ? "http://portal:3000" : portalOrigin;
  const zammadOrigin = publicOrigin("WASALX_ZAMMAD_PUBLIC_ORIGIN", "http://127.0.0.1:8081");
  // Browser loopback belongs to the host; logout originates in Keycloak's network.
  const zammadBackchannelOrigin = new URL(zammadOrigin).hostname === "127.0.0.1"
    ? "http://zammad-nginx:8080" : zammadOrigin;
  return { portalOrigin, portalBackchannelOrigin, zammadBackchannelOrigin };
}

function readReconciliationConfig() {
  const qualificationOwnerPassword = required("WASALX_QUALIFICATION_OWNER_PASSWORD");
  const isolationOwnerPassword = required("WASALX_ISOLATION_OWNER_PASSWORD");
  const platformPassword = required("WASALX_PLATFORM_OPERATOR_PASSWORD");
  const smtp = {
    host: (process.env.WASALX_KEYCLOAK_SMTP_HOST ?? "").trim(),
    port: (process.env.WASALX_KEYCLOAK_SMTP_PORT ?? "").trim(),
    from: (process.env.WASALX_KEYCLOAK_SMTP_FROM ?? "").trim(),
    user: (process.env.WASALX_KEYCLOAK_SMTP_USER ?? "").trim(),
    password: process.env.WASALX_KEYCLOAK_SMTP_PASSWORD ?? "",
  };
  const smtpConfigured = Object.values(smtp).every(Boolean);
  const passwordResetEnabled = process.env.WASALX_KEYCLOAK_PASSWORD_RESET_ENABLED === "true";
  const routableEmail = value => {
    const domain = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value)
      && !/(?:^|\.)(?:invalid|local|localhost|example|test)$/u.test(domain)
      && !/(?:^|\.)example\.(?:com|net|org)$/u.test(domain);
  };

  if (Object.values(smtp).some(Boolean) && !smtpConfigured) {
    throw new Error("Keycloak SMTP configuration must be complete");
  }
  if (smtpConfigured && (!/^[1-9]\d{0,4}$/u.test(smtp.port) || Number(smtp.port) > 65_535 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(smtp.from))) {
    throw new Error("Keycloak SMTP configuration is invalid");
  }
  if (qualificationOwnerEmail && !routableEmail(qualificationOwnerEmail)) {
    throw new Error("WASALX_QUALIFICATION_OWNER_EMAIL must be a routable email address");
  }
  if (smtpConfigured && passwordResetEnabled && !qualificationOwnerEmail) {
    throw new Error("WASALX_QUALIFICATION_OWNER_EMAIL is required when password recovery is enabled");
  }

  if (new Set([adminPassword, qualificationOwnerPassword, isolationOwnerPassword, platformPassword]).size !== 4) {
    throw new Error("Keycloak qualification passwords must be distinct");
  }
  if (isolationOwnerEmail) {
    if (!routableEmail(isolationOwnerEmail)) {
      throw new Error("WASALX_ISOLATION_OWNER_EMAIL must be a routable email address");
    }
  }

  return {
    qualificationOwnerPassword, isolationOwnerPassword, platformPassword,
    presentation: { smtp, smtpConfigured, passwordResetEnabled },
  };
}

async function reconcile(token, qualificationOwner, qualificationOwnerId, isolationOwner, isolationOwnerId, config) {
  const {
    qualificationOwnerPassword, isolationOwnerPassword, platformPassword, presentation,
  } = config;
  await reconcileRealmPresentation(token, "wasalx", presentation);
  await reconcileRealmPresentation(token, "wasalx-platform", presentation);
  await reconcileUser(token, "wasalx", qualificationOwner, qualificationOwnerId);
  if (isolationOwnerEmail) {
    await reconcileUser(token, "wasalx", isolationOwner, isolationOwnerId);
  }
  stage = "qualification owner password reset";
  await resetPassword(token, "wasalx", qualificationOwnerUsername, qualificationOwnerPassword);
  await reconcileTotpEnrollment(token, "wasalx", qualificationOwnerUsername);
  if (isolationOwnerEmail) {
    stage = "isolation owner password reset";
    await resetPassword(token, "wasalx", isolationOwnerUsername, isolationOwnerPassword);
    await reconcileTotpEnrollment(token, "wasalx", isolationOwnerUsername);
  }
  await reconcilePublicClients(token, config);
  await reconcileCompanySignIn(token);
  await reconcileAccountProvisioner(token);
  stage = "platform password reset";
  await resetPassword(token, "wasalx-platform", platformOperatorUsername, platformPassword);
  await reconcileTotpEnrollment(token, "wasalx-platform", platformOperatorUsername);
  process.stdout.write("Keycloak local users initialized.\n");
}

async function reconcilePublicClients(token, { portalOrigin, portalBackchannelOrigin, zammadBackchannelOrigin }, { requireExisting = false } = {}) {
  const portal = {
    clientId: portalClientId,
    name: "WasalX Portal",
    enabled: true,
    publicClient: true,
    bearerOnly: false,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    frontchannelLogout: false,
    protocol: "openid-connect",
    redirectUris: [`${portalOrigin}/auth/callback`, `${portalOrigin}/invitations/callback`],
    webOrigins: [portalOrigin],
    attributes: {
      "pkce.code.challenge.method": "S256",
      "post.logout.redirect.uris": `${portalOrigin}/*`,
      "backchannel.logout.url": `${portalBackchannelOrigin}/auth/backchannel-logout`,
      "backchannel.logout.session.required": "true",
    },
    protocolMappers: [{
      name: "wasalx-control-api-audience",
      protocol: "openid-connect",
      protocolMapper: "oidc-audience-mapper",
      consentRequired: false,
      config: {
        "included.client.audience": "wasalx-control-api",
        "id.token.claim": "false",
        "access.token.claim": "true",
        "introspection.token.claim": "true",
      },
    }, companySignInMapper, ...companySessionMappers],
    defaultClientScopes: ["basic", "web-origins", "acr", "roles", "profile", "email"],
    optionalClientScopes: ["address", "phone", "offline_access", "microprofile-jwt"],
  };
  const qualificationZammad = {
    clientId: qualificationZammadClientId,
    name: "WasalX Qualification Zammad",
    enabled: false,
    publicClient: true,
    bearerOnly: false,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    // Native Zammad receives server-to-server logout through its configured endpoint.
    frontchannelLogout: false,
    protocol: "openid-connect",
    redirectUris: [],
    webOrigins: [],
    attributes: {
      "pkce.code.challenge.method": "S256",
      "post.logout.redirect.uris": "",
      "backchannel.logout.url": `${zammadBackchannelOrigin}/auth/openid_connect/backchannel_logout`,
      "backchannel.logout.session.required": "true",
    },
    defaultClientScopes: ["basic", "web-origins", "acr", "roles", "profile", "email"],
  };
  const platform = {
    "clientId": platformClientId,
    "name": "WasalX Platform Operations Portal",
    "enabled": true,
    "publicClient": true,
    "bearerOnly": false,
    "standardFlowEnabled": true,
    "implicitFlowEnabled": false,
    "directAccessGrantsEnabled": false,
    "serviceAccountsEnabled": false,
    "frontchannelLogout": true,
    "protocol": "openid-connect",
    "redirectUris": [
      `${portalOrigin}/platform/auth/callback`
    ],
    "webOrigins": [
      portalOrigin
    ],
    "attributes": {
      "pkce.code.challenge.method": "S256",
      "post.logout.redirect.uris": `${portalOrigin}/*`
    },
    "protocolMappers": [
      {
        "name": "wasalx-platform-api-audience",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-audience-mapper",
        "consentRequired": false,
        "config": {
          "included.client.audience": "wasalx-platform-api",
          "id.token.claim": "false",
          "access.token.claim": "true",
          "introspection.token.claim": "true"
        }
      },
      {
        "name": "authentication-method-reference",
        "protocol": "openid-connect",
        "protocolMapper": "oidc-amr-mapper",
        "consentRequired": false,
        "config": {
          "id.token.claim": "true",
          "access.token.claim": "true",
          "lightweight.claim": "false"
        }
      }
    ],
    "defaultClientScopes": [
      "basic",
      "web-origins",
      "acr",
      "roles",
      "profile",
      "email"
    ],
    "optionalClientScopes": []
  };
  const clients = [["wasalx", portal], ["wasalx", qualificationZammad], ["wasalx-platform", platform]];
  const updates = [];
  for (const [realm, client] of clients) {
    const id = await lookupClient(token, realm, client.clientId);
    if (requireExisting && !id) {
      throw new BootstrapLookupError(`Keycloak seeded client is missing for ${realm} (${client.clientId})`);
    }
    updates.push({ realm, client, id });
  }
  for (const { realm, client, id } of updates) {
    await reconcileClient(token, realm, client, id);
  }
}

// Names the company sign-in a session came from; absent for WasalX's own sign-in.
const companySignInMapper = {
  name: "company-sign-in",
  protocol: "openid-connect",
  protocolMapper: "oidc-usersessionmodel-note-mapper",
  consentRequired: false,
  config: {
    "user.session.note": "identity_provider",
    "claim.name": "identity_provider",
    "jsonType.label": "String",
    "id.token.claim": "true",
    "access.token.claim": "true",
    "introspection.token.claim": "true",
  },
};
const companySessionMappers = [
  ["identity_provider_identity", "broker_identity"],
  ["company_binding", "company_binding"],
].map(([note, claim]) => ({
  name: claim === "broker_identity" ? "company-broker-identity" : "company-binding",
  protocol: "openid-connect",
  protocolMapper: "oidc-usersessionmodel-note-mapper",
  consentRequired: false,
  config: {
    "user.session.note": note,
    "claim.name": claim,
    "jsonType.label": "String",
    "access.token.claim": "true",
  },
}));
const staffBrowserFlow = "wasalx-browser-step-up-v2";
const companyStepUpFlow = "wasalx-company-step-up";

// Lets the portal send people straight to their company's sign-in, and asks them for
// WasalX's own authenticator code when an action needs two-step evidence.
async function reconcileCompanySignIn(token) {
  if (!provisionerSecret) return;
  const realm = "wasalx";
  stage = `${realm} company sign-in`;
  const call = async (path, method = "GET", body) => {
    const response = await adminRequest(baseUrl, token, realm, `/authentication${path}`, method, body);
    if (!response.ok) throw new Error(`Keycloak company sign-in reconciliation failed for ${realm}`);
    return method === "GET" ? readJson(response) : response.body?.cancel();
  };
  const executions = flow => call(`/flows/${flow}/executions`);
  const require = async (flow, match, requirement, change = {}) => {
    const execution = (await executions(flow)).find(match);
    await call(`/flows/${flow}/executions`, "PUT", { ...execution, requirement, ...change });
    return execution;
  };

  const redirector = execution => execution.providerId === "identity-provider-redirector";
  const redirect = (await executions(staffBrowserFlow)).find(redirector);
  if (!redirect) await call(`/flows/${staffBrowserFlow}/executions/execution`, "POST", { provider: "identity-provider-redirector" });
  // After the session cookie (10) and before the password form (20).
  if (redirect?.requirement !== "ALTERNATIVE" || redirect.priority !== 15) {
    await require(staffBrowserFlow, redirector, "ALTERNATIVE", { priority: 15 });
  }

  const flows = await call("/flows");
  const existing = flows.find(flow => flow.alias === companyStepUpFlow);
  if (existing) {
    const steps = await executions(companyStepUpFlow);
    if (steps.length === 6 && steps.every(step => step.requirement === (step.authenticationFlow ? "CONDITIONAL" : "REQUIRED")
      && (step.providerId !== "conditional-level-of-authentication" || step.authenticationConfig))) return;
    // An interrupted run left it incomplete.
    await call(`/flows/${existing.id}`, "DELETE");
  }
  await call("/flows", "POST", {
    alias: companyStepUpFlow, providerId: "basic-flow", topLevel: true, builtIn: false,
    description: "Authenticator code after company sign-in, when the action needs it",
  });
  for (const [name, level, maximumAge, authenticator] of [
    ["wasalx-company-loa1", "1", "28800", "allow-access-authenticator"],
    ["wasalx-company-loa2", "2", "0", "auth-otp-form"],
  ]) {
    await call(`/flows/${companyStepUpFlow}/executions/flow`, "POST", {
      alias: name, type: "basic-flow", provider: "registration-page-form", description: `LoA ${level} after company sign-in`,
    });
    await require(companyStepUpFlow, execution => execution.displayName === name, "CONDITIONAL");
    for (const provider of ["conditional-level-of-authentication", authenticator]) {
      await call(`/flows/${name}/executions/execution`, "POST", { provider });
      const { id } = await require(name, execution => execution.providerId === provider, "REQUIRED");
      if (provider !== authenticator) await call(`/executions/${id}/config`, "POST", {
        alias: `${name}-condition`, config: { "loa-condition-level": level, "loa-max-age": maximumAge },
      });
    }
  }
}

// The control API signs in as this client to create accounts for invitees and to set up
// company sign-in. It also reads the sign-in history for the audit log. Its roles are in the staff realm only; operators live in another realm.
async function reconcileAccountProvisioner(token) {
  if (!provisionerSecret) return;
  const realm = "wasalx";
  const existingId = await lookupClient(token, realm, provisionerClientId);
  await reconcileClient(token, realm, {
    clientId: provisionerClientId,
    name: "WasalX account provisioner",
    enabled: true,
    publicClient: false,
    bearerOnly: false,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
    fullScopeAllowed: false,
    clientAuthenticatorType: "client-secret",
    secret: provisionerSecret,
    protocol: "openid-connect",
    redirectUris: [],
    webOrigins: [],
    defaultClientScopes: ["basic", "roles", "kc-admin-api"],
    optionalClientScopes: [],
  }, existingId);
  const id = existingId ?? await lookupClient(token, realm, provisionerClientId);
  const managementId = await lookupClient(token, realm, "realm-management");
  stage = `${realm} account provisioner role`;
  const read = async path => {
    const response = await adminRequest(baseUrl, token, realm, path);
    if (!response.ok) throw new Error(`Keycloak account provisioner lookup failed for ${realm}`);
    return readJson(response);
  };
  const account = await read(`/clients/${id}/service-account-user`);
  const roles = [];
  for (const name of ["manage-users", "manage-identity-providers", "view-events"]) {
    roles.push(await read(`/clients/${managementId}/roles/${name}`));
  }
  for (const path of [
    `/users/${account.id}/role-mappings/clients/${managementId}`,
    `/clients/${id}/scope-mappings/clients/${managementId}`,
  ]) {
    const response = await adminRequest(baseUrl, token, realm, path, "POST", roles);
    if (response.status !== 204) throw new Error(`Keycloak account provisioner role failed for ${realm}`);
  }
}

const clientOrigins = readClientOrigins();
const reconciliationConfig = mode === "reconcile" ? { ...readReconciliationConfig(), ...clientOrigins } : undefined;
let stage = "administrator authentication";
try {
  const token = await login(baseUrl, { username: adminUsername, password: adminPassword }, mode === "preserve-existing" ? 1 : 12);
  if (mode === "preserve-existing") {
    for (const realm of ["wasalx", "wasalx-platform"]) {
      stage = `${realm} realm lookup`;
      const response = await adminRequest(baseUrl, token, realm, "");
      if (response.status === 404) throw new BootstrapLookupError(`Keycloak realm is missing for ${realm}`);
      if (!response.ok || (await readJson(response))?.realm !== realm) throw new Error("Keycloak realm lookup failed");
    }
  }
  const qualificationOwner = {
    id: "10000000-0000-4000-8000-000000000001",
    username: qualificationOwnerUsername,
    email: qualificationOwnerEmail || "fixture-0006@example.test",
    emailVerified: true,
    enabled: true,
    firstName: "Qualification",
    lastName: "Owner",
    requiredActions: ["CONFIGURE_TOTP"],
  };
  const isolationOwner = {
    username: isolationOwnerUsername,
    email: isolationOwnerEmail,
    emailVerified: true,
    enabled: true,
    firstName: "Isolation",
    lastName: "Owner",
    requiredActions: ["CONFIGURE_TOTP"],
  };
  const qualificationOwnerId = await lookupUserForReconciliation(token, "wasalx", qualificationOwner, qualificationOwnerUsernameEnv);
  const isolationOwnerId = isolationOwnerEmail
    ? await lookupUserForReconciliation(token, "wasalx", isolationOwner, isolationOwnerUsernameEnv)
    : undefined;
  await lookupUserForReconciliation(token, "wasalx-platform", {
    id: "10000000-0000-4000-8000-000000000002",
    username: platformOperatorUsername,
  }, platformOperatorUsernameEnv);

  if (mode === "preserve-existing") {
    if (isolationOwnerEmail && !isolationOwnerId) {
      throw new BootstrapLookupError("Keycloak seeded isolation user is missing for wasalx");
    }
    await reconcilePublicClients(token, clientOrigins, { requireExisting: true });
    await reconcileCompanySignIn(token);
    await reconcileAccountProvisioner(token);
    process.stdout.write("Keycloak existing realms and users verified. Public clients reconciled.\n");
  } else {
    await reconcile(token, qualificationOwner, qualificationOwnerId, isolationOwner, isolationOwnerId, reconciliationConfig);
  }
} catch (error) {
  process.stderr.write(error instanceof UsernameMismatchError || error instanceof BootstrapLookupError
    ? `${error.message}\n`
    : `Keycloak local-user bootstrap failed during ${stage}.\n`);
  process.exitCode = 1;
}
