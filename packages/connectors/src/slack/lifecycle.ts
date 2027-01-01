import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  defaultResolveDns,
  pinnedDispatcher,
  resolveAndValidate,
  type ResolveDns,
} from "../../../core/src/custom-http-transport.js";
import {
  cancelResponseBody,
  fetchWithPool,
  readBoundedBytes,
  UTF8_FATAL_DECODER,
} from "../../../core/src/http-pool.js";
import {
  matchesSlackIdentity,
  SLACK_API_BASE,
  SlackAuthTestSchema,
  SlackBotCredentialSchema,
  SlackReservedInstallationSchema,
} from "./oauth.js";

const targetSchema = SlackReservedInstallationSchema.safeExtend({
  revisionId: z.uuid(),
  connectionVersion: z.string().regex(/^[1-9][0-9]{0,18}$/u),
});
export type SlackLifecycleTarget = z.infer<typeof targetSchema>;
type Operation = "health" | "disconnect";
type Request = Readonly<SlackLifecycleTarget & { operation: Operation }>;
type Claim = Request & { authorized: true } & (
    | { operation: "health" }
    | { operation: "disconnect"; status: "STARTED"; exclusiveBot: true }
  );

export type SlackLifecycleDependencies = {
  /**
   * Authenticate and authorize the actor, load the current OAuth reservation
   * independently, and hold the exact app/workspace claim through work.
   * Disconnect requires a newly committed, single-use STARTED receipt and
   * exclusive control of the bot (revocation also removes its memberships).
   * Never reissue work for a pending receipt, including after a crash.
   */
  withInstallationClaim(
    request: Request,
    work: (claim: Claim) => Promise<void>,
  ): Promise<void>;
  resolve(
    reference: string,
    owner: { kind: "exact"; expectedReference: string },
  ): Promise<unknown>;
  resolveDns?: ResolveDns;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

const revoked = z.object({
  ok: z.literal(true),
  revoked: z.literal(true),
  error: z.never().optional(),
});
const rejected = z.object({
  ok: z.literal(false),
  error: z.enum([
    "invalid_auth",
    "token_revoked",
    "token_expired",
    "account_inactive",
  ]),
});

async function requestSlack(
  method: "auth.test" | "auth.revoke",
  token: string,
  address: { address: string; family: number },
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
) {
  signal.throwIfAborted();
  const agent = pinnedDispatcher(address, signal);
  // Slack documents auth.revoke as GET, but it mutates. Disable transport
  // replay, including fetch's automatic second dispatch for HTTP 421.
  let dispatched = false;
  const dispatcher = agent.compose((dispatch) => (options, handler) => {
    if (dispatched) throw new Error();
    dispatched = true;
    return dispatch({ ...options, idempotent: false }, handler);
  });
  let response: Response | undefined;
  try {
    response = await fetchWithPool(
      new URL(`${SLACK_API_BASE}/${method}`),
      {
        method: method === "auth.test" ? "POST" : "GET",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
          "accept-encoding": "identity",
          "content-type": "application/x-www-form-urlencoded",
        },
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal,
      },
      dispatcher,
      fetchImpl,
    );
    const { headers } = response;
    if (
      response.status !== 200 ||
      response.redirected ||
      headers.has("content-range") ||
      (headers.get("content-encoding") ?? "identity") !== "identity" ||
      headers.get("content-type")?.split(";")[0].trim().toLowerCase() !==
        "application/json"
    )
      throw new Error();
    const bytes = await readBoundedBytes(
      response,
      64 * 1024,
      () => new Error(),
    );
    const length = headers.get("content-length");
    if (length !== null && length !== String(bytes.length)) throw new Error();
    return JSON.parse(UTF8_FATAL_DECODER.decode(bytes)) as unknown;
  } finally {
    if (response) cancelResponseBody(response);
    await agent.destroy();
  }
}

type Result =
  | "INVALID_BINDING"
  | "CLAIM_REQUIRED"
  | "INVALID_CREDENTIAL"
  | "AUTH_REJECTED"
  | "IDENTITY_MISMATCH"
  | "UNAVAILABLE"
  | "VERIFIED"
  | "TOKEN_REVOKED"
  | "OUTCOME_UNKNOWN";

async function run(
  target: SlackLifecycleTarget,
  operation: Operation,
  deps: SlackLifecycleDependencies,
): Promise<Result> {
  const parsed = targetSchema.safeParse(target);
  if (!parsed.success) return "INVALID_BINDING";
  const request = Object.freeze({ ...parsed.data, operation });
  const { secretReference } = request;
  const {
    timeoutMs = 15_000,
    resolveDns = defaultResolveDns,
    fetchImpl,
  } = deps;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000)
    return "INVALID_BINDING";
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let used = false;
  let mutating = false;
  let result: Result = "CLAIM_REQUIRED";
  try {
    const work = deps.withInstallationClaim(request, async (claim) => {
      signal.throwIfAborted();
      if (used) throw new Error();
      used = true;
      if (
        !isDeepStrictEqual(claim, {
          ...request,
          authorized: true,
          ...(operation === "disconnect"
            ? { status: "STARTED", exclusiveBot: true }
            : {}),
        })
      )
        return;
      const [address] = await resolveAndValidate(
        new URL(SLACK_API_BASE).hostname,
        resolveDns,
      );
      signal.throwIfAborted();
      const credential = SlackBotCredentialSchema.safeParse(
        await deps.resolve(secretReference, {
          kind: "exact",
          expectedReference: secretReference,
        }),
      );
      if (!credential.success) {
        result = "INVALID_CREDENTIAL";
        return;
      }
      const { accessToken } = credential.data;
      const raw = await requestSlack(
        "auth.test",
        accessToken,
        address,
        signal,
        fetchImpl,
      );
      const auth = SlackAuthTestSchema.safeParse(raw);
      if (!auth.success) {
        result = rejected.safeParse(raw).success
          ? "AUTH_REJECTED"
          : "UNAVAILABLE";
        return;
      }
      if (!matchesSlackIdentity(request, auth.data)) {
        result = "IDENTITY_MISMATCH";
        return;
      }
      if (operation === "health") {
        result = "VERIFIED";
        return;
      }
      signal.throwIfAborted();
      mutating = true;
      result = "OUTCOME_UNKNOWN";
      const receipt = await requestSlack(
        "auth.revoke",
        accessToken,
        address,
        signal,
        fetchImpl,
      );
      result = revoked.safeParse(receipt).success
        ? "TOKEN_REVOKED"
        : "OUTCOME_UNKNOWN";
    });
    const deadline = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      }),
    );
    await Promise.race([work, deadline]);
    return result;
  } catch {
    return mutating ? "OUTCOME_UNKNOWN" : "UNAVAILABLE";
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export async function checkSlackHealth(
  target: SlackLifecycleTarget,
  deps: SlackLifecycleDependencies,
) {
  const reason = await run(target, "health", deps);
  const state =
    reason === "VERIFIED"
      ? "WORKING"
      : reason === "UNAVAILABLE"
        ? "DEGRADED"
        : "ACTION_REQUIRED";
  return { state, reason } as const;
}

/**
 * Only ok + revoked confirms retirement of this token. Keep the app/workspace
 * reserved until independent provider evidence proves removal of this exact
 * installation (including ruling out a later reinstall). Never delete secrets
 * or infer uninstall from invalid_auth, a timeout, or token revocation.
 */
export async function disconnectSlackBot(
  target: SlackLifecycleTarget,
  deps: SlackLifecycleDependencies,
) {
  const reason = await run(target, "disconnect", deps);
  return {
    token:
      reason === "TOKEN_REVOKED"
        ? "REVOKED"
        : reason === "OUTCOME_UNKNOWN"
          ? "UNKNOWN"
          : "NOT_ATTEMPTED",
    reason,
    unbind: "RECONCILIATION_REQUIRED",
  } as const;
}
