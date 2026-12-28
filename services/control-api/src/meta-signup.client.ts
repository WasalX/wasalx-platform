import { createHash, randomUUID } from "node:crypto";
import { verifyMetaCredentialMetadata, type MetaCredentialMetadata } from "@wasalx/core/meta-account-relation";
import { metaId, metaSignupGrantCandidates, metaSignupPhone, metaSignupChoiceAdmission, object } from "@wasalx/core/meta-signup";
import { graphBaseUrl, metaGraphRequest, MetaGraphClientError } from "./meta-groups.client.js";
import type { MetaSignupChoice } from "./meta-signup.types.js";

export type SignupConfig = { appId: string; configId: string; graphVersion: string; secretReference: string; origin: string;
  variant?: "STANDARD" | "BUSINESS_APP" };
export type VerifiedSignupChoice = MetaSignupChoice & { businessId: string; wabaId: string; phoneId: string; proofSha256: string;
  lastOnboardedTime?: number };

const WABA_DISCOVERY_CONCURRENCY = 4;
const PHONE_DISCOVERY_CONCURRENCY = 6;
const MAX_DISCOVERY_INFLIGHT = 6;
const MAX_DISCOVERY_PHONES = 100;

type GraphReader = (
  path: string,
  query: Record<string, string>,
  signal: AbortSignal,
) => Promise<unknown>;

/** Same customer credential for every discovery edge; no platform-token fallback. */
export class MetaSignupClient {
  private readonly transport;
  constructor(private readonly config: SignupConfig, private readonly token?: string, beforeRequest?: () => Promise<void>) {
    this.transport = { baseUrl: graphBaseUrl(process.env.META_GRAPH_BASE_URL ?? "https://graph.facebook.com"), graphVersion: config.graphVersion, beforeRequest };
  }

  async exchange(code: string, appSecret: string) {
    // Meta specifies GET for exchange; it is a one-use MUTATION, never a retryable read.
    const response = object(await metaGraphRequest(this.transport, "/oauth/access_token", "GET", "mutation", undefined,
      { client_id: this.config.appId, client_secret: appSecret, code }, AbortSignal.timeout(10_000), `${this.config.appId}|${appSecret}`));
    const token = response?.access_token;
    // eslint-disable-next-line no-control-regex -- Reject exact ASCII control/space bytes at the credential boundary.
    if (typeof token !== "string" || token.length < 16 || token.length > 4096 || /[\x00-\x20\x7f]/u.test(token)) throw unavailable(false);
    return token;
  }

  async inspect(appSecret: string): Promise<{ metadata: MetaCredentialMetadata; candidates: ReturnType<typeof metaSignupGrantCandidates> }> {
    const response = await metaGraphRequest(this.transport, "/debug_token", "GET", "read", undefined,
      { input_token: this.token! }, undefined, `${this.config.appId}|${appSecret}`);
    return { metadata: verifyMetaCredentialMetadata(response, { appId: this.config.appId }), candidates: metaSignupGrantCandidates(response) };
  }

  async discover(appSecret: string): Promise<{ metadata: MetaCredentialMetadata; choices: VerifiedSignupChoice[] }> {
    const { metadata, candidates } = await this.inspect(appSecret);
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    const limit = createLimiter(MAX_DISCOVERY_INFLIGHT);
    const boundedRead: GraphReader = (path, query, currentSignal) =>
      limit(() => {
        currentSignal.throwIfAborted();
        return this.read(path, query, currentSignal);
      });
    let accountIds = candidates.accountIds;
    if (!accountIds.length && candidates.userId) {
      accountIds = (await this.list(`/${candidates.userId}/assigned_whatsapp_business_accounts`, "id,name", signal, boundedRead)).map(row => String(row.id));
    }
    if (!accountIds.length) return { metadata, choices: [] };
    // Bound the whole response and never silently truncate a choice set.
    if (accountIds.length > 20) throw unavailable();
    const ownedByBusiness = new Map<string, Promise<Set<string>>>();
    const ownedWabaIds = (ownerId: string) => {
      let pending = ownedByBusiness.get(ownerId);
      if (!pending) {
        pending = this.list(`/${ownerId}/owned_whatsapp_business_accounts`, "id", signal, boundedRead)
          .then(rows => new Set(rows.map(row => String(row.id))));
        pending.catch(() => undefined);
        ownedByBusiness.set(ownerId, pending);
      }
      return pending;
    };
    let firstError: unknown;
    let hasError = false;
    const fail = (error: unknown) => {
      if (!hasError) {
        hasError = true;
        firstError = error;
        controller.abort();
      }
    };
    let discoveredPhones = 0;
    const wabaChoices = await mapBounded(accountIds, WABA_DISCOVERY_CONCURRENCY, signal, fail, async (wabaId) => {
      const account = object(await boundedRead(`/${wabaId}`, { fields: "id,name,owner_business{id,name}" }, signal));
      const owner = object(account?.owner_business);
      if (account?.id !== wabaId || !metaId(owner?.id)) throw unavailable();
      const ownerId = owner.id;
      const owned = await ownedWabaIds(ownerId);
      if (!owned.has(wabaId)) throw unavailable();
      const phones = await this.list(
        `/${wabaId}/phone_numbers`,
        "id,display_phone_number,verified_name,status,code_verification_status,account_mode,host_platform",
        signal,
        boundedRead,
        MAX_DISCOVERY_PHONES,
      );
      discoveredPhones += phones.length;
      if (discoveredPhones > MAX_DISCOVERY_PHONES) throw unavailable();
      return mapBounded(phones, PHONE_DISCOVERY_CONCURRENCY, signal, fail, async (row) => {
        const phoneId = String(row.id);
        const maybeBusinessAppSelectable =
          this.config.variant === "BUSINESS_APP" &&
          row.status === "CONNECTED" &&
          row.host_platform === "CLOUD_API" &&
          row.account_mode === "LIVE";
        const fetchVariant = async () => {
          try {
            return object(await boundedRead(`/${phoneId}`, { fields: "id,is_on_biz_app,platform_type" }, signal));
          } catch (error) {
            if (!(error instanceof MetaGraphClientError) || error.retryable || ![400, 403].includes(error.providerStatus ?? 0)) throw error;
            // Older pinned Graph capability can omit these fields. That is not standard-number proof.
            return undefined;
          }
        };
        const fetchTimestamp = async (): Promise<{ value?: number; error?: unknown }> => {
          try {
            const timestamp = object(await boundedRead(`/${phoneId}`, { fields: "id,last_onboarded_time" }, signal));
            if (
              timestamp &&
              timestamp.id === row.id &&
              Number.isSafeInteger(timestamp.last_onboarded_time) &&
              Number(timestamp.last_onboarded_time) > 0 &&
              Number(timestamp.last_onboarded_time) <= Math.floor(Date.now() / 1000)
            ) {
              return { value: Number(timestamp.last_onboarded_time) };
            }
            return {};
          } catch (error) {
            // Optional timestamp support cannot invent a fresh window or veto the actual one-shot request.
            if (!(error instanceof MetaGraphClientError)) return { error };
            return {};
          }
        };
        const [variant, timestampResult] = maybeBusinessAppSelectable
          ? await Promise.all([fetchVariant(), fetchTimestamp()])
          : [await fetchVariant(), undefined];
        const facts = metaSignupPhone(
          {
            ...row,
            is_on_biz_app: variant?.id === row.id ? variant?.is_on_biz_app : undefined,
            platform_type: variant?.id === row.id ? variant?.platform_type : undefined,
          },
          phoneId,
        );
        const admission = metaSignupChoiceAdmission(
          { ...facts, phoneId, wabaId },
          undefined,
          "NEW_NUMBER",
          this.config.variant,
        );
        let lastOnboardedTime: number | undefined;
        if (admission.selectable && this.config.variant === "BUSINESS_APP") {
          if (timestampResult?.error !== undefined) throw timestampResult.error;
          lastOnboardedTime = timestampResult?.value;
        }
        return {
          choiceId: randomUUID(),
          businessId: ownerId,
          wabaId,
          phoneId,
          businessName: label(owner.name),
          accountName: label(account.name),
          displayPhoneNumber: label(row.display_phone_number),
          ...(typeof row.verified_name === "string" ? { verifiedName: label(row.verified_name) } : {}),
          mode: facts.mode,
          numberState: facts.numberState,
          ...admission,
          ...(lastOnboardedTime !== undefined ? { lastOnboardedTime } : {}),
          proofSha256: createHash("sha256").update(JSON.stringify({ owner: ownerId, wabaId, row, facts })).digest("hex"),
        };
      });
    });
    if (hasError) throw firstError;
    signal.throwIfAborted();
    const choices = wabaChoices.flat();
    if (choices.length > MAX_DISCOVERY_PHONES) throw unavailable();
    return { metadata, choices };
  }

  private read(path: string, query: Record<string, string>, signal?: AbortSignal) {
    return metaGraphRequest(this.transport, path, "GET", "read", undefined, query, signal, this.token);
  }

  private async list(
    path: string,
    fields: string,
    signal: AbortSignal,
    reader: GraphReader = (nextPath, query, currentSignal) => this.read(nextPath, query, currentSignal),
    maxItems?: number,
  ) {
    const result: Record<string, unknown>[] = [];
    const seenIds = new Set<string>();
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 20; page++) {
      signal.throwIfAborted();
      const response = object(await reader(path, { fields, limit: "100", ...(after ? { after } : {}) }, signal));
      if (!Array.isArray(response?.data) || response.data.length > 100) throw unavailable();
      for (const item of response.data) {
        const row = object(item);
        if (!row || !metaId(row.id) || seenIds.has(row.id)) throw unavailable();
        seenIds.add(row.id);
        result.push(row);
        if (maxItems !== undefined && result.length > maxItems) throw unavailable();
      }
      const paging = object(response.paging);
      if (response.paging !== undefined && !paging) throw unavailable();
      if (paging?.next === undefined) return result;
      const cursor = object(paging.cursors)?.after;
      if (typeof paging.next !== "string" || typeof cursor !== "string" || !/^[A-Za-z0-9_+/=-]{1,2048}$/u.test(cursor) || seen.has(cursor)) throw unavailable();
      seen.add(cursor); after = cursor;
    }
    throw unavailable();
  }
}

function createLimiter(limit: number) {
  let active = 0;
  const waiters: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }
    active += 1;
    try {
      return await work();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  };
}

async function mapBounded<T, R>(
  items: readonly T[],
  concurrency: number,
  signal: AbortSignal,
  onFailure: (error: unknown) => void,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (!signal.aborted) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      try {
        results[index] = await work(items[index]!, index);
      } catch (error) {
        onFailure(error);
        return;
      }
    }
  };
  const slots = Math.min(items.length, Math.max(1, concurrency));
  await Promise.all(Array.from({ length: slots }, worker));
  return results;
}

// eslint-disable-next-line no-control-regex -- Remove ASCII control bytes from untrusted provider display labels.
function label(value: unknown) { return typeof value === "string" ? value.replace(/[\x00-\x1f\x7f]/gu, "").slice(0, 160) : ""; }
function unavailable(outcomeKnown = true) { return new MetaGraphClientError("META_SIGNUP_DISCOVERY_UNAVAILABLE", "Meta account details could not be verified.", false, undefined, outcomeKnown); }
