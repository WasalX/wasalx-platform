import { randomUUID } from "node:crypto";
import { isUUID } from "class-validator";
import { cancelResponseBody, fetchWithPool, getSharedOutboundHttpPool, readBoundedBytes, UTF8_FATAL_DECODER } from "@wasalx/core/http-pool";
import { metaId, object } from "@wasalx/core/meta-signup";
import { isMetaCredentialSecretReference, metaCredentialRotationReference } from "./connection-secret-reference.js";

type SocialMode =
  | { provider: "instagram"; authMode: "INSTAGRAM_LOGIN" | "PAGE_OAUTH" }
  | { provider: "messenger"; authMode: "PAGE_OAUTH" };

export type MetaSocialOAuthConfig = SocialMode & {
  tenantId: string;
  connectionId: string;
  appId: string;
  graphVersion: string;
  portalOrigin: string;
  callbackPath: string;
};

export type MetaSocialSecrets = {
  appSecret(): Promise<string>;
  storeMetaCredential(reference: string, value: { accessToken: string }): Promise<void>;
  resolveToken(reference: string): Promise<string>;
};

export type MetaSocialBinding = SocialMode & {
  appId: string;
  accountId: string;
  pageId?: string;
  secretReference: string;
  scopes: string[];
  issuedAt: number;
  expiresAt: number | null;
};

type Selection = {
  accountId?: string;
  pageId?: string;
  selectPage?: (pageIds: readonly string[]) => Promise<string>;
};

const pageScopes = ["pages_show_list", "pages_manage_metadata"];
const modes: { identity: SocialMode; scopes: string[]; fields: string[] }[] = [
  {
    identity: { provider: "instagram", authMode: "INSTAGRAM_LOGIN" },
    scopes: ["instagram_business_basic", "instagram_business_manage_messages", "instagram_business_manage_comments"],
    fields: ["messages", "messaging_postbacks", "messaging_seen", "comments"],
  },
  {
    identity: { provider: "instagram", authMode: "PAGE_OAUTH" },
    scopes: [...pageScopes, "pages_read_engagement", "instagram_basic", "instagram_manage_messages", "instagram_manage_comments"],
    // The Page edge takes Page fields. Instagram comments and seen events are
    // configured on the Instagram webhook object in the Meta App Dashboard.
    fields: ["messages", "messaging_postbacks"],
  },
  {
    identity: { provider: "messenger", authMode: "PAGE_OAUTH" },
    scopes: [...pageScopes, "pages_messaging"],
    fields: ["messages", "messaging_postbacks", "message_deliveries", "message_reads"],
  },
];

type Failure = "CONFIG" | "INPUT" | "PROVIDER" | "CREDENTIAL" | "SCOPE" | "ACCOUNT" | "PAGE_SELECTION_REQUIRED" | "REFRESH" | "SUBSCRIPTION";
export class MetaSocialOAuthError extends Error {
  constructor(readonly reason: Failure) {
    super(`META_SOCIAL_${reason}`);
  }
}

function requireValue(ok: unknown, reason: Failure): asserts ok {
  if (!ok) throw new MetaSocialOAuthError(reason);
}

function credential(value: unknown): string {
  requireValue(typeof value === "string" && /^[!-~]{16,4096}$/u.test(value), "CREDENTIAL");
  return value;
}

function checkedId(id: unknown, expected?: string) {
  requireValue(metaId(id) && id[0] !== "0" && (expected === undefined || id === expected), "ACCOUNT");
  return id;
}

function verifyScopes(granted: unknown, required: string[]) {
  requireValue(Array.isArray(granted) && granted.length <= 100 &&
    granted.every(scope => typeof scope === "string" && /^[a-z][a-z0-9_]{0,127}$/u.test(scope)) &&
    required.every(scope => granted.includes(scope)), "SCOPE");
}

function verifyTargets(grants: unknown, required: string[], pageId: string, accountId: string) {
  if (grants === undefined) return;
  requireValue(Array.isArray(grants) && grants.length <= 100, "SCOPE");
  for (const grant of grants) {
    const row = object(grant);
    requireValue(row && typeof row.scope === "string", "SCOPE");
    if (!required.includes(row.scope) || row.target_ids === undefined) continue;
    const targets = row.target_ids;
    requireValue(Array.isArray(targets) && targets.every(metaId) &&
      (targets.includes(pageId) || (row.scope.startsWith("instagram_") && targets.includes(accountId))), "SCOPE");
  }
}

const seconds = () => Math.floor(Date.now() / 1000);
type Row = Record<string, unknown>;

/**
 * Construct only from server configuration and the claimed tenant/connection.
 * The lifecycle generates, verifies and consumes state before exchange, fences
 * writes in the store callback, and activates the new reference by CAS. Never
 * log authorization URLs, provider requests, credentials or callback inputs.
 */
export class MetaSocialOAuthClient {
  readonly #config: MetaSocialOAuthConfig;
  readonly #mode: typeof modes[number];
  readonly #redirect: string;
  readonly #graph: string;
  readonly #secrets: MetaSocialSecrets;

  constructor(config: MetaSocialOAuthConfig, secrets: MetaSocialSecrets) {
    this.#config = { ...config };
    this.#secrets = secrets;
    const mode = modes.find(({ identity }) => identity.provider === config.provider && identity.authMode === config.authMode);
    const { portalOrigin, callbackPath, graphVersion, appId } = config;
    requireValue(mode && isUUID(config.tenantId) && isUUID(config.connectionId) && metaId(appId) && appId[0] !== "0" &&
      typeof graphVersion === "string" && /^v[1-9]\d{0,2}\.\d{1,3}$/u.test(graphVersion) &&
      typeof portalOrigin === "string" && URL.canParse(portalOrigin) && new URL(portalOrigin).origin === portalOrigin &&
      portalOrigin.startsWith("https://") && typeof callbackPath === "string" &&
      /^(?:\/[A-Za-z0-9_-]+)+\/?$/u.test(callbackPath), "CONFIG");
    this.#mode = mode;
    this.#redirect = portalOrigin + callbackPath;
    this.#graph = `https://graph.${mode.identity.authMode === "INSTAGRAM_LOGIN" ? "instagram" : "facebook"}.com/${graphVersion}`;
  }

  authorizationUrl(state: string) {
    requireValue(typeof state === "string" && /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{21,511}$/u.test(state), "INPUT");
    const { appId, graphVersion, authMode } = this.#config;
    const url = new URL(authMode === "INSTAGRAM_LOGIN"
      ? "https://www.instagram.com/oauth/authorize" : `https://www.facebook.com/${graphVersion}/dialog/oauth`);
    url.search = new URLSearchParams({ client_id: appId, redirect_uri: this.#redirect, response_type: "code",
      scope: this.#mode.scopes.join(","), state }).toString();
    return url.href;
  }

  async exchange(code: string, selection: Selection = {}): Promise<MetaSocialBinding> {
    requireValue(typeof code === "string" && /^[!-~]{1,4096}$/u.test(code) && !code.includes("#"), "INPUT");
    const { accountId, pageId, selectPage } = selection;
    if (accountId !== undefined) checkedId(accountId);
    if (pageId !== undefined) checkedId(pageId);
    const direct = this.#config.authMode === "INSTAGRAM_LOGIN";
    requireValue(!direct || (pageId === undefined && selectPage === undefined), "INPUT");
    const appSecret = await secret(() => this.#secrets.appSecret());
    const params = { client_id: this.#config.appId, client_secret: appSecret, redirect_uri: this.#redirect, code };
    if (direct) {
      const body = new FormData();
      for (const [key, value] of Object.entries({ ...params, grant_type: "authorization_code" })) body.set(key, value);
      const result = await request("https://api.instagram.com/oauth/access_token", {}, undefined, body);
      // Meta documents a single data row. Some versions return that row directly.
      const row = result.data === undefined ? result :
        Array.isArray(result.data) && result.data.length === 1 ? object(result.data[0]) : undefined;
      const permissions = row?.permissions;
      verifyScopes(typeof permissions === "string" ? permissions.split(",") : permissions, this.#mode.scopes);
      const scopedId = checkedId(row?.user_id);
      const long = await request("https://graph.instagram.com/access_token", {
        grant_type: "ig_exchange_token", client_secret: appSecret, access_token: credential(row?.access_token),
      });
      return this.#saveInstagram(long, accountId, scopedId);
    }

    // Facebook specifies GET even for single-use codes. Never retry an exchange.
    const endpoint = `${this.#graph}/oauth/access_token`;
    const short = await request(endpoint, params);
    const long = await request(endpoint, {
      client_id: params.client_id, client_secret: appSecret, grant_type: "fb_exchange_token",
      fb_exchange_token: credential(short.access_token),
    });
    const userToken = credential(long.access_token);
    const user = await this.#inspect(userToken, appSecret);
    const linked = this.#config.provider === "instagram";
    const pages = await list(`${this.#graph}/me/accounts`, userToken, linked
      ? "id,access_token,tasks,instagram_business_account" : "id,access_token,tasks");
    let chosen = pageId;
    if (chosen === undefined && pages.size > 1) {
      requireValue(selectPage, "PAGE_SELECTION_REQUIRED");
      try { chosen = await selectPage([...pages.keys()]); }
      catch { throw new MetaSocialOAuthError("PAGE_SELECTION_REQUIRED"); }
    } else if (chosen === undefined) {
      chosen = pages.keys().next().value;
    }
    const selectedId = checkedId(chosen);
    const page = pages.get(selectedId);
    requireValue(page, "ACCOUNT");
    const tasks = page.tasks;
    requireValue(Array.isArray(tasks) && tasks.includes(linked ? "MODERATE" : "MESSAGING") &&
      ["MODERATE", "MANAGE", "CREATE_CONTENT"].some(task => tasks.includes(task)), "SCOPE");
    const token = credential(page.access_token);
    const id = checkedId(linked ? object(page.instagram_business_account)?.id : page.id, accountId);
    verifyTargets(user.grants, this.#mode.scopes, selectedId, id);
    const expiresAt = await this.#verifyPage(token, appSecret, selectedId, id);
    return this.#store(token, id, expiresAt, selectedId);
  }

  async #inspect(token: string, appSecret: string, pageId?: string) {
    const { appId } = this.#config;
    const data = object((await request(`${this.#graph}/debug_token`, { input_token: token }, `${appId}|${appSecret}`)).data);
    requireValue(data && data.is_valid === true && data.app_id === appId && data.type === (pageId ? "PAGE" : "USER"), "CREDENTIAL");
    if (pageId && data.profile_id !== undefined) checkedId(data.profile_id, pageId);
    const required = this.#mode.scopes.filter(scope => !pageId || scope !== "pages_show_list");
    verifyScopes(data.scopes, required);
    const now = seconds();
    let expiresAt: number | null = null;
    for (const value of [data.expires_at, data.data_access_expires_at === undefined ? 0 : data.data_access_expires_at]) {
      requireValue(typeof value === "number" && Number.isSafeInteger(value) && (value === 0 || value > now), "CREDENTIAL");
      if (value && (!expiresAt || value < expiresAt)) expiresAt = value;
    }
    return { expiresAt, grants: data.granular_scopes };
  }

  async #verifyPage(token: string, appSecret: string, pageId: string, accountId: string) {
    const { expiresAt, grants } = await this.#inspect(token, appSecret, pageId);
    verifyTargets(grants, this.#mode.scopes, pageId, accountId);
    const linked = this.#config.provider === "instagram";
    const me = await request(`${this.#graph}/me`, { fields: linked ? "id,instagram_business_account" : "id" }, token);
    checkedId(me.id, pageId);
    checkedId(linked ? object(me.instagram_business_account)?.id : me.id, accountId);
    return expiresAt;
  }

  async #instagramIdentity(token: string, accountId?: string, scopedId?: string) {
    const me = await request(`${this.#graph}/me`, { fields: "id,user_id" }, token);
    // /me.id is app-scoped. Webhooks identify the professional account by user_id.
    checkedId(me.id, scopedId);
    return checkedId(me.user_id, accountId);
  }

  async #saveInstagram(result: Row, expectedId?: string, scopedId?: string) {
    const token = credential(result.access_token);
    const ttl = result.expires_in;
    requireValue(result.token_type === "bearer" && typeof ttl === "number" && Number.isSafeInteger(ttl) &&
      ttl > 0 && ttl <= 60 * 86400, "CREDENTIAL");
    const expiresAt = seconds() + ttl;
    const accountId = await this.#instagramIdentity(token, expectedId, scopedId);
    return this.#store(token, accountId, expiresAt);
  }

  async #store(accessToken: string, accountId: string, expiresAt: number | null, pageId?: string): Promise<MetaSocialBinding> {
    const { tenantId, connectionId, appId } = this.#config;
    const issuedAt = seconds();
    requireValue(expiresAt === null || expiresAt > issuedAt, "CREDENTIAL");
    const secretReference = metaCredentialRotationReference(tenantId, connectionId, randomUUID());
    try { await this.#secrets.storeMetaCredential(secretReference, { accessToken }); }
    catch { throw new MetaSocialOAuthError("CREDENTIAL"); }
    return { ...this.#mode.identity, appId, accountId, ...(pageId ? { pageId } : {}),
      scopes: [...this.#mode.scopes], secretReference, issuedAt, expiresAt };
  }

  async #load(binding: MetaSocialBinding) {
    const { tenantId, connectionId, appId, provider, authMode } = this.#config;
    const { secretReference, expiresAt, issuedAt } = binding;
    requireValue(binding.provider === provider && binding.authMode === authMode && binding.appId === appId &&
      typeof secretReference === "string" && isMetaCredentialSecretReference(secretReference, tenantId, connectionId) &&
      Number.isSafeInteger(issuedAt) && issuedAt > 0 && issuedAt <= seconds() &&
      (expiresAt === null ? authMode === "PAGE_OAUTH" : Number.isSafeInteger(expiresAt) && expiresAt > seconds()), "CREDENTIAL");
    checkedId(binding.accountId);
    if (authMode === "PAGE_OAUTH") checkedId(binding.pageId);
    else requireValue(binding.pageId === undefined, "ACCOUNT");
    verifyScopes(binding.scopes, this.#mode.scopes);
    return secret(() => this.#secrets.resolveToken(secretReference));
  }

  async refresh(binding: MetaSocialBinding) {
    requireValue(this.#config.authMode === "INSTAGRAM_LOGIN" && Number.isSafeInteger(binding.issuedAt) &&
      seconds() - binding.issuedAt >= 86400, "REFRESH");
    const token = await this.#load(binding);
    await this.#instagramIdentity(token, binding.accountId);
    const long = await request("https://graph.instagram.com/refresh_access_token",
      { grant_type: "ig_refresh_token", access_token: token });
    return this.#saveInstagram(long, binding.accountId);
  }

  async health(binding: MetaSocialBinding) {
    return this.#subscription(binding, false);
  }

  /** Only after the lifecycle claims this account. Serialize by app and Page to preserve shared subscriptions. */
  async subscribe(binding: MetaSocialBinding) {
    return this.#subscription(binding, true);
  }

  async #subscription(binding: MetaSocialBinding, activate: boolean) {
    const { pageId, accountId } = binding;
    const token = await this.#load(binding);
    let expiresAt = binding.expiresAt;
    if (pageId) {
      expiresAt = await this.#verifyPage(token, await secret(() => this.#secrets.appSecret()), pageId, accountId);
    } else {
      await this.#instagramIdentity(token, accountId);
    }
    const url = `${this.#graph}/${pageId ?? accountId}/subscribed_apps`;
    const apps = await list(url, token);
    const app = apps.get(this.#config.appId);
    const fields = app ? app.subscribed_fields : [];
    requireValue(Array.isArray(fields) && fields.length <= 128 &&
      fields.every(field => typeof field === "string" && /^[a-z_]{1,128}$/u.test(field)), "SUBSCRIPTION");
    const subscribed = this.#mode.fields.every(field => fields.includes(field));
    if (subscribed || !activate) return { subscribed, expiresAt };
    const subscribed_fields = [...new Set([...fields, ...this.#mode.fields])].join(",");
    const result = await request(url, {}, token, new URLSearchParams({ subscribed_fields }));
    requireValue(result.success === true, "SUBSCRIPTION");
    return { subscribed: true, expiresAt };
  }
}

async function secret(resolve: () => Promise<string>) {
  try { return credential(await resolve()); }
  catch { throw new MetaSocialOAuthError("CREDENTIAL"); }
}

// Reconstruct pagination on the fixed origin. Never forward bearer tokens to paging.next.
async function list(url: string, token: string, fields?: string) {
  const rows = new Map<string, Row>();
  const seen = new Set<string>();
  const deadline = AbortSignal.timeout(30_000);
  let after: string | undefined;
  for (let page = 0; page < 20; page++) {
    const query = { limit: "100", ...(fields ? { fields } : {}), ...(after ? { after } : {}) };
    const result = await request(url, query, token, undefined, deadline);
    requireValue(Array.isArray(result.data) && result.data.length <= 100, "PROVIDER");
    for (const item of result.data) {
      const row = object(item);
      requireValue(row, "PROVIDER");
      const id = checkedId(row.id);
      requireValue(!rows.has(id), "PROVIDER");
      rows.set(id, row);
    }
    if (result.paging === undefined) return rows;
    const paging = object(result.paging);
    requireValue(paging, "PROVIDER");
    if (paging.next === undefined) return rows;
    const cursor = object(paging.cursors)?.after;
    requireValue(typeof paging.next === "string" && paging.next && typeof cursor === "string" &&
      /^[A-Za-z0-9_+/=-]{1,2048}$/u.test(cursor) && !seen.has(cursor), "PROVIDER");
    seen.add(cursor);
    after = cursor;
  }
  throw new MetaSocialOAuthError("PROVIDER");
}

async function request(endpoint: string, query: Record<string, string>, bearer?: string,
  body?: FormData | URLSearchParams, deadline?: AbortSignal) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(query).toString();
  try {
    const timeout = AbortSignal.timeout(10_000);
    const response = await fetchWithPool(url, {
      method: body ? "POST" : "GET", body, redirect: "error", cache: "no-store",
      headers: { accept: "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      signal: deadline ? AbortSignal.any([deadline, timeout]) : timeout,
    }, getSharedOutboundHttpPool("meta-graph"));
    if (!response.ok) {
      cancelResponseBody(response);
      throw new MetaSocialOAuthError("PROVIDER");
    }
    const bytes = await readBoundedBytes(response, 1024 * 1024, () => new MetaSocialOAuthError("PROVIDER"));
    // Instagram can emit a numeric user_id beyond Number.MAX_SAFE_INTEGER.
    const result = object(JSON.parse(UTF8_FATAL_DECODER.decode(bytes), (key, value, context?: { source?: string }) =>
      key === "user_id" && typeof value === "number" ? context?.source : value));
    requireValue(result && result.error === undefined && result.error_type === undefined, "PROVIDER");
    return result;
  } catch {
    // Transport, JSON and streaming errors may echo tokens, codes or provider PII.
    throw new MetaSocialOAuthError("PROVIDER");
  }
}
