import { z } from "zod";
import {
  cancelResponseBody,
  fetchWithPool,
  getSharedOutboundHttpPool,
} from "../../../core/src/http-pool.js";
import { ProviderError } from "../types.js";
import {
  createXAdapter,
  validateXConfig,
  type XConfig,
  type XTransport,
} from "./index.js";
import {
  checkXMedia,
  uploadXMedia,
  xMediaGrant,
  type XMediaAsset,
  type XMediaGrant,
  type XMediaPending,
  type XMediaTransport,
} from "./media.js";
import { sameXGrant, xOAuthAccessToken, xOAuthBoundGrant } from "./oauth.js";

const access = xOAuthBoundGrant.extend({
  accessToken: xOAuthAccessToken,
  expiresAt: z.int().positive(),
  meteredApproved: z.literal(true),
  subscriptionVerified: z.literal(true),
});
type Grant = z.infer<typeof xOAuthBoundGrant>;
type Binding = Pick<Grant, "tenantId" | "connectionId" | "accountId">;
type Request = Parameters<XMediaTransport>[0];

export interface XOutboundOptions {
  /** Trusted snapshot of the grant verified by X OAuth, without secrets. */
  grant: Grant;
  /** Read current authorization and the matching user token atomically. Never refresh here. */
  resolveAccess(
    expected: Grant,
    signal: AbortSignal,
  ): Promise<z.infer<typeof access> | null>;
  signal?: AbortSignal;
  /** Server dependency for synthetic tests. Never sourced from tenant config. */
  fetchImpl?: typeof fetch;
}

const denied = () =>
  new ProviderError("X access denied", false, "X_ACCESS_DENIED");

function matches(binding: Binding, grant: Grant) {
  return (
    binding.tenantId === grant.tenantId &&
    binding.connectionId === grant.connectionId &&
    binding.accountId === grant.accountId
  );
}

// Only the private adapter and upload protocol construct bodies. Neither the
// authenticated transport nor a raw Response escapes to their callers.
function bindTransport(
  { grant, resolveAccess, signal: upstream, fetchImpl }: XOutboundOptions,
  binding: Binding,
  scopes: string[],
  allowed: (request: Request) => boolean,
): XMediaTransport {
  const { data: expected } = xOAuthBoundGrant.safeParse(grant);
  const { data: approved } = xOAuthBoundGrant.shape.scopes.safeParse(scopes);
  if (
    !expected ||
    !matches(binding, expected) ||
    !approved ||
    !approved.every((scope) => expected.scopes.includes(scope)) ||
    typeof resolveAccess !== "function"
  )
    throw denied();

  const send = async (request: Request, signal: AbortSignal) => {
    const { path, method, body } = request;
    const json = body === undefined ? undefined : JSON.stringify(body);
    const { data: current } = access.safeParse(
      await resolveAccess(structuredClone(expected), signal),
    );
    if (
      !current ||
      !sameXGrant(expected, current) ||
      current.expiresAt <= Date.now()
    )
      throw denied();

    const headers = new Headers({
      authorization: `Bearer ${current.accessToken}`,
    });
    if (json !== undefined) headers.set("content-type", "application/json");
    signal.throwIfAborted();
    const response = await fetchWithPool(
      `https://api.x.com${path}`,
      { method, headers, body: json, redirect: "error", signal },
      getSharedOutboundHttpPool("x"),
      fetchImpl,
    );
    if (
      signal.aborted ||
      response.redirected ||
      (response.status >= 300 && response.status < 400)
    ) {
      cancelResponseBody(response);
      throw denied();
    }
    // The adapter owns the local deadline through its bounded body read.
    // Propagate upstream cancellation even for streams that ignore fetch abort.
    if (!response.body) return response;
    return new Response(
      response.body.pipeThrough(new TransformStream(), { signal }),
      {
        status: response.status,
        headers: response.headers,
      },
    );
  };

  return async (request) => {
    if (!matches(request, expected) || !allowed(request)) throw denied();
    const signal = upstream
      ? AbortSignal.any([upstream, request.signal])
      : request.signal;
    signal.throwIfAborted();
    let stop!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      stop = () => reject(denied());
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([aborted, send(request, signal)]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
}

export function createAuthenticatedXAdapter(
  config: XConfig,
  options: XOutboundOptions,
) {
  const validated = validateXConfig(config);
  const { access } = validated;
  if (access.mode !== "approved" || !access.target) throw denied();
  const { peerId, route } = access.target;
  const path =
    route.kind === "mention"
      ? "/2/tweets"
      : `/2/dm_conversations/with/${peerId}/messages`;
  const transport: XTransport = bindTransport(
    options,
    validated,
    access.scopes,
    (r) => r.method === "POST" && r.path === path && r.body !== undefined,
  );
  return createXAdapter(validated, transport);
}

function mediaOperation({ method, path, body }: Request) {
  if (method === "GET")
    return (
      body === undefined &&
      /^\/2\/media\/upload\?command=STATUS&media_id=[1-9]\d{0,18}$/u.test(path)
    );
  if (method !== "POST") return false;
  if (body === undefined)
    return /^\/2\/media\/upload\/[1-9]\d{0,18}\/finalize$/u.test(path);
  return (
    path === "/2/media/upload" ||
    path === "/2/media/upload/initialize" ||
    /^\/2\/media\/upload\/[1-9]\d{0,18}\/append$/u.test(path)
  );
}

export function createAuthenticatedXMedia(
  input: XMediaGrant,
  options: XOutboundOptions,
) {
  const { data: dispatch } = xMediaGrant.safeParse(input);
  if (!dispatch) throw denied();
  const transport = bindTransport(
    options,
    dispatch.owner,
    dispatch.scopes,
    mediaOperation,
  );
  return {
    upload: (asset: XMediaAsset, bytes: Uint8Array) =>
      uploadXMedia(dispatch, asset, bytes, transport),
    check: (asset: XMediaAsset, receipt: XMediaPending) =>
      checkXMedia(dispatch, asset, receipt, transport),
  };
}
