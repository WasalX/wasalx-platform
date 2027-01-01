import { randomUUID } from "node:crypto";
import { isUUID } from "class-validator";
import {
  cancelResponseBody,
  fetchOnceWithPool,
  fetchWithPool,
  getSharedOutboundHttpPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "@wasalx/core/http-pool";
import { MetaSocialRegistration } from "@wasalx/core/meta-social-apps";
import { isMetaSocialId } from "@wasalx/core/meta-social-setup";
import { metaId, object } from "@wasalx/core/meta-signup";
import {
  isMetaCredentialSecretReference as owned,
  metaCredentialRotationReference as rotation,
} from "./connection-secret-reference.js";
import * as meta from "./meta-social-oauth.config.js";

export type MetaSocialOAuthConfig = meta.SocialMode &
  MetaSocialRegistration & {
    tenantId: string;
    connectionId: string;
  };
type Credential = { accessToken: string };
export type MetaSocialSecrets = {
  appSecret(): Promise<string>;
  storeMetaCredential(ref: string, value: Credential): Promise<void>;
  resolveToken(ref: string): Promise<string>;
  withPageWrite?(post: () => Promise<void>): Promise<void>;
};
type Target = { accountId: string; pageId?: string };
export type MetaSocialBinding = meta.SocialMode &
  Target & {
    appId: string;
    secretReference: string;
    scopes: string[];
    issuedAt: number;
    expiresAt: number | null;
  };
type Selection = Partial<Target> & {
  selectPage?: (ids: readonly string[]) => Promise<string>;
};

type Failure =
  | "CONFIG"
  | "INPUT"
  | "PROVIDER"
  | "CREDENTIAL"
  | "SCOPE"
  | "ACCOUNT"
  | "PAGE_SELECTION_REQUIRED"
  | "REFRESH"
  | "SUBSCRIPTION";

export class MetaSocialOAuthError extends Error {
  constructor(readonly reason: Failure) {
    super(`META_SOCIAL_${reason}`);
  }
}

function check(ok: unknown, reason: Failure): asserts ok {
  if (!ok) throw new MetaSocialOAuthError(reason);
}
type Row = Record<string, unknown>;
const integer = (v: unknown): v is number => Number.isSafeInteger(v);
const seconds = () => Math.floor(Date.now() / 1000);
function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}
function credential(value: unknown) {
  check(matches(value, /^[!-~]{16,4096}$/u), "CREDENTIAL");
  return value;
}
function id(value: unknown, expected?: string) {
  check(isMetaSocialId(value), "ACCOUNT");
  check(expected === undefined || expected === value, "ACCOUNT");
  return value;
}

function single(result: Row, reason: Failure) {
  const { data } = result;
  if (data === undefined) return result;
  const row = Array.isArray(data) && data.length === 1 && object(data[0]);
  check(row && result.user_id === undefined && result.id === undefined, reason);
  return row;
}
function scopes(value: unknown, required: string[]) {
  check(Array.isArray(value) && value.length <= 100, "SCOPE");
  for (const s of value) check(matches(s, /^[a-z][a-z0-9_]{0,127}$/u), "SCOPE");
  for (const s of required) check(value.includes(s), "SCOPE");
}

function targets(grants: unknown, required: string[], target: Target) {
  if (grants === undefined) return;
  check(Array.isArray(grants) && grants.length <= 100, "SCOPE");
  for (const item of grants) {
    const { scope, target_ids: ids } = object(item) ?? {};
    check(typeof scope === "string", "SCOPE");
    if (!required.includes(scope) || ids === undefined) continue;
    check(Array.isArray(ids) && ids.every(metaId), "SCOPE");
    const ig = scope.startsWith("instagram_") && ids.includes(target.accountId);
    check(ig || ids.includes(id(target.pageId)), "SCOPE");
  }
}

async function guarded<T>(
  fn: () => Promise<T>,
  reason: Failure = "CREDENTIAL",
) {
  try {
    return await fn();
  } catch {
    throw new MetaSocialOAuthError(reason);
  }
}

/** Server-only. The lifecycle claims state before exchange, fences secret writes
 * and activates staged references. Never log URLs, requests or callback inputs. */
export class MetaSocialOAuthClient {
  readonly #config: MetaSocialOAuthConfig;
  readonly #secrets: MetaSocialSecrets;
  readonly #redirect: string;
  readonly #graph: string;
  readonly #login: string;
  readonly #scopes: string[];
  readonly #fields: string[];
  readonly #identity: meta.SocialMode;

  constructor(config: MetaSocialOAuthConfig, secrets: MetaSocialSecrets) {
    const mode = meta.protocol(config);
    const { tenantId, connectionId } = config;
    const { portalOrigin, callbackPath, graphVersion } = config;
    check(mode && isUUID(tenantId) && isUUID(connectionId), "CONFIG");
    check(MetaSocialRegistration.safeParse(config).success, "CONFIG");
    this.#config = { ...config };
    this.#secrets = secrets;
    this.#redirect = portalOrigin + callbackPath;
    this.#identity = { ...mode.identity };
    this.#scopes = mode.scopes.split(",");
    this.#fields = mode.fields.split(",");
    const direct = config.authMode === "INSTAGRAM_LOGIN";
    this.#graph = (direct ? meta.igGraph : meta.pageGraph) + "/" + graphVersion;
    this.#login = direct
      ? meta.igLogin
      : `${meta.pageLogin}/${graphVersion}/dialog/oauth`;
  }

  authorizationUrl(state: string) {
    check(matches(state, /^[A-Za-z0-9_~-][A-Za-z0-9._~-]{21,511}$/u), "INPUT");
    const params = new URLSearchParams({
      client_id: this.#config.appId,
      redirect_uri: this.#redirect,
      response_type: "code",
      scope: this.#scopes.join(","),
      state,
    });
    return this.#login + "?" + params;
  }
  #appSecret() {
    return guarded(() => this.#secrets.appSecret().then(credential));
  }

  async exchange(code: string, selection: Selection = {}) {
    check(matches(code, /^[!-~]{1,4096}$/u) && !code.includes("#"), "INPUT");
    const { accountId, pageId, selectPage } = selection;
    if (accountId !== undefined) id(accountId);
    if (pageId !== undefined) id(pageId);
    const direct = this.#identity.authMode === "INSTAGRAM_LOGIN";
    if (direct)
      check(pageId === undefined && selectPage === undefined, "INPUT");
    const client_secret = await this.#appSecret();
    const app = { client_id: this.#config.appId, client_secret };
    const params = { ...app, redirect_uri: this.#redirect, code };
    if (direct) {
      const body = new FormData();
      for (const [key, value] of Object.entries(params)) body.set(key, value);
      body.set("grant_type", "authorization_code");
      const row = single(
        await request(meta.igCode, {}, undefined, body),
        "SCOPE",
      );
      const p = row.permissions;
      scopes(typeof p === "string" ? p.split(",") : p, this.#scopes);
      const scoped = id(row.user_id);
      const long = await request(meta.igGraph + "/access_token", {
        grant_type: "ig_exchange_token",
        client_secret,
        access_token: credential(row.access_token),
      });
      return this.#saveInstagram(long, accountId, scoped);
    }

    // Facebook specifies GET for a single-use code. No request here retries.
    const endpoint = this.#graph + "/oauth/access_token";
    const short = await request(endpoint, params);
    const long = await request(endpoint, {
      ...app,
      grant_type: "fb_exchange_token",
      fb_exchange_token: credential(short.access_token),
    });
    const user = credential(long.access_token);
    const proof = await this.#inspect(user, client_secret);
    const linked = this.#identity.provider === "instagram";
    const fields =
      "id,access_token,tasks" + (linked ? ",instagram_business_account" : "");
    const pages = await list(this.#graph + "/me/accounts", user, fields);
    let choice = pageId;
    if (choice === undefined && pages.size > 1) {
      check(selectPage, "PAGE_SELECTION_REQUIRED");
      const ids = [...pages.keys()];
      choice = await guarded(() => selectPage(ids), "PAGE_SELECTION_REQUIRED");
    } else if (choice === undefined) choice = pages.keys().next().value;
    const row = pages.get(id(choice));
    check(row, "ACCOUNT");
    const tasks = row.tasks;
    check(Array.isArray(tasks), "SCOPE");
    check(tasks.includes(linked ? "MODERATE" : "MESSAGING"), "SCOPE");
    const admins = ["MODERATE", "MANAGE", "CREATE_CONTENT"];
    const canSubscribe = admins.some((task) => tasks.includes(task));
    check(canSubscribe, "SCOPE");
    const token = credential(row.access_token);
    const target = {
      pageId: id(row.id),
      accountId: this.#account(row, accountId),
    };
    targets(proof.grants, this.#scopes, target);
    const expiry = await this.#verifyPage(token, client_secret, target);
    return this.#store(token, target, expiry);
  }

  #account(row: Row, expected?: string) {
    const linked = this.#identity.provider === "instagram";
    const account = linked ? object(row.instagram_business_account) : row;
    return id(account?.id, expected);
  }

  async #inspect(token: string, secret: string, pageId?: string) {
    const { appId } = this.#config;
    const url = this.#graph + "/debug_token";
    const bearer = appId + "|" + secret;
    const result = await request(url, { input_token: token }, bearer);
    const data = object(result.data);
    check(data?.is_valid === true && data.app_id === appId, "CREDENTIAL");
    check(data.type === (pageId ? "PAGE" : "USER"), "CREDENTIAL");
    if (pageId && data.profile_id !== undefined) id(data.profile_id, pageId);
    const required = this.#scopes.filter(
      (s) => !pageId || s !== "pages_show_list",
    );
    scopes(data.scopes, required);
    let expiresAt: number | null = null;
    const { expires_at, data_access_expires_at = 0 } = data;
    for (const time of [expires_at, data_access_expires_at]) {
      check(integer(time), "CREDENTIAL");
      if (time === 0) continue;
      check(time > seconds(), "CREDENTIAL");
      expiresAt = Math.min(time, expiresAt ?? time);
    }
    return { expiresAt, grants: data.granular_scopes };
  }
  async #verifyPage(token: string, secret: string, target: Target) {
    const proof = await this.#inspect(token, secret, target.pageId);
    targets(proof.grants, this.#scopes, target);
    const linked = this.#identity.provider === "instagram";
    const fields = linked ? "id,instagram_business_account" : "id";
    const me = await request(this.#graph + "/me", { fields }, token);
    id(me.id, target.pageId);
    this.#account(me, target.accountId);
    return proof.expiresAt;
  }
  async #instagram(token: string, expected?: string, scoped?: string) {
    const fields = "id,user_id";
    const result = await request(this.#graph + "/me", { fields }, token);
    const me = single(result, "ACCOUNT");
    // /me.id is app-scoped. Webhook account IDs use user_id.
    id(me.id, scoped);
    return id(me.user_id, expected);
  }
  async #saveInstagram(row: Row, expected?: string, scoped?: string) {
    const token = credential(row.access_token);
    const ttl = row.expires_in;
    check(row.token_type === "bearer" && typeof ttl === "number", "CREDENTIAL");
    check(integer(ttl) && ttl > 0 && ttl <= 60 * 86400, "CREDENTIAL");
    const expiry = seconds() + ttl;
    const accountId = await this.#instagram(token, expected, scoped);
    return this.#store(token, { accountId }, expiry);
  }

  async #store(
    accessToken: string,
    target: Target,
    expiresAt: number | null,
  ): Promise<MetaSocialBinding> {
    const { tenantId, connectionId, appId } = this.#config;
    const issuedAt = seconds();
    check(expiresAt === null || expiresAt > issuedAt, "CREDENTIAL");
    const ref = rotation(tenantId, connectionId, randomUUID());
    await guarded(() =>
      this.#secrets.storeMetaCredential(ref, { accessToken }),
    );
    return {
      ...this.#identity,
      ...target,
      appId,
      scopes: [...this.#scopes],
      secretReference: ref,
      issuedAt,
      expiresAt,
    };
  }

  async #load(binding: MetaSocialBinding) {
    const { provider, authMode, appId, tenantId, connectionId } = this.#config;
    const { secretReference: ref, issuedAt, expiresAt, pageId } = binding;
    check(
      binding.provider === provider && binding.authMode === authMode,
      "CREDENTIAL",
    );
    check(binding.appId === appId && typeof ref === "string", "CREDENTIAL");
    check(owned(ref, tenantId, connectionId), "CREDENTIAL");
    check(
      integer(issuedAt) && issuedAt > 0 && issuedAt <= seconds(),
      "CREDENTIAL",
    );
    if (expiresAt === null) check(authMode === "PAGE_OAUTH", "CREDENTIAL");
    else check(integer(expiresAt) && expiresAt > seconds(), "CREDENTIAL");
    id(binding.accountId);
    if (authMode === "PAGE_OAUTH") id(pageId);
    else check(pageId === undefined, "ACCOUNT");
    scopes(binding.scopes, this.#scopes);
    return guarded(() => this.#secrets.resolveToken(ref).then(credential));
  }

  async refresh(binding: MetaSocialBinding) {
    const { issuedAt, accountId } = binding;
    check(this.#identity.authMode === "INSTAGRAM_LOGIN", "REFRESH");
    check(integer(issuedAt) && seconds() - issuedAt >= 86400, "REFRESH");
    const token = await this.#load(binding);
    await this.#instagram(token, accountId);
    const long = await request(meta.igGraph + "/refresh_access_token", {
      grant_type: "ig_refresh_token",
      access_token: token,
    });
    return this.#saveInstagram(long, accountId);
  }

  health(binding: MetaSocialBinding) {
    return this.#subscription(binding, false);
  }
  /** The lifecycle claims the account and serializes updates by app and Page. */
  subscribe(binding: MetaSocialBinding) {
    return this.#subscription(binding, true);
  }
  async #subscription(binding: MetaSocialBinding, activate: boolean) {
    const { pageId, accountId } = binding;
    const token = await this.#load(binding);
    let expiresAt = binding.expiresAt;
    if (pageId) {
      const secret = await this.#appSecret();
      expiresAt = await this.#verifyPage(token, secret, { pageId, accountId });
    } else await this.#instagram(token, accountId);
    const url = `${this.#graph}/${pageId ?? accountId}/subscribed_apps`;
    const app = (await list(url, token)).get(this.#config.appId);
    const fields = app ? app.subscribed_fields : [];
    check(Array.isArray(fields) && fields.length <= 128, "SUBSCRIPTION");
    for (const f of fields)
      check(matches(f, /^[a-z_]{1,128}$/u), "SUBSCRIPTION");
    const subscribed = this.#fields.every((f) => fields.includes(f));
    if (subscribed || !activate) return { subscribed, expiresAt };
    const union = new Set([...fields, ...this.#fields]);
    const subscribed_fields = [...union].join(",");
    const body = new URLSearchParams({ subscribed_fields });
    const post = async () => {
      const result = await request(url, {}, token, body);
      check(result.success === true, "SUBSCRIPTION");
    };
    if (pageId && this.#secrets.withPageWrite)
      await this.#secrets.withPageWrite(post);
    else await post();
    return { subscribed: true, expiresAt };
  }
}

// Use cursors on the pinned host. Never follow paging.next with a bearer.
async function list(url: string, token: string, fields?: string) {
  const rows = new Map<string, Row>();
  const seen = new Set<string>();
  const deadline = AbortSignal.timeout(30000);
  const query: Record<string, string> = { limit: "100" };
  if (fields) query.fields = fields;
  for (let page = 0; page < 20; page++) {
    const result = await request(url, query, token, undefined, deadline);
    const { data } = result;
    check(Array.isArray(data) && data.length <= 100, "PROVIDER");
    for (const item of data) {
      const row = object(item);
      check(row, "PROVIDER");
      const key = id(row.id);
      check(!rows.has(key), "PROVIDER");
      rows.set(key, row);
    }
    if (result.paging === undefined) return rows;
    const paging = object(result.paging);
    check(paging, "PROVIDER");
    if (paging.next === undefined) return rows;
    check(typeof paging.next === "string" && paging.next, "PROVIDER");
    const cursor = object(paging.cursors)?.after;
    check(matches(cursor, /^[A-Za-z0-9_+/=-]{1,2048}$/u), "PROVIDER");
    check(!seen.has(cursor), "PROVIDER");
    seen.add(cursor);
    query.after = cursor;
  }
  throw new MetaSocialOAuthError("PROVIDER");
}

// Read exact integer lexemes for IDs and array entries (granular target_ids).
function graphValue(key: string, value: unknown, ctx?: { source?: string }) {
  const isId = /^(?:id|user_id|app_id|profile_id|\d+)$/u.test(key);
  return isId && typeof value === "number" ? ctx?.source : value;
}

async function request(
  endpoint: string,
  query: Record<string, string>,
  bearer?: string,
  body?: FormData | URLSearchParams,
  deadline?: AbortSignal,
) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(query).toString();
  const headers: Record<string, string> = { accept: "application/json" };
  if (bearer) headers.authorization = "Bearer " + bearer;
  const timeout = AbortSignal.timeout(10000);
  const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
  const pool = getSharedOutboundHttpPool("meta-graph");
  // Transport, JSON and stream errors can include codes, tokens or PII.
  return guarded(async () => {
    const method = body ? "POST" : "GET";
    const init: RequestInit = {
      method,
      body,
      headers,
      signal,
      redirect: "error",
      cache: "no-store",
    };
    // Meta also uses GET for single-use codes, token exchanges and refreshes.
    const send =
      body || "code" in query || "grant_type" in query
        ? fetchOnceWithPool
        : fetchWithPool;
    const response = await send(url, init, pool);
    if (!response.ok) cancelResponseBody(response);
    check(response.ok, "PROVIDER");
    const invalid = () => new MetaSocialOAuthError("PROVIDER");
    const bytes = await readBoundedBytes(response, 1024 * 1024, invalid);
    const raw = UTF8_FATAL_DECODER.decode(bytes);
    const result = object(JSON.parse(raw, graphValue));
    check(
      result && result.error === undefined && result.error_type === undefined,
      "PROVIDER",
    );
    return result;
  }, "PROVIDER");
}
