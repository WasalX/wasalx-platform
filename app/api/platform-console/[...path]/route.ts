import {
  authenticatePlatformPortalRequest,
  platformAuthErrorResponse,
} from "../../../../lib/platform-request-auth";
import { allowedPlatformProxyRoute } from "../../../../lib/platform-proxy-routes";
import { BoundedBodyError, readBoundedBody } from "../../../../lib/bounded-json";
import { decodeCsv } from "../../../../lib/csv.ts";

import { platformOperatorRecoveryScope } from "../../../../lib/platform-operator-recovery-scope.ts";
import { platformOidcConfiguration } from "../../../../lib/platform-oidc.ts";
import { parseMetaTransitionOperatorRequest, type MetaTransitionOperatorAction } from "../../../../packages/core/src/meta-transition-operator-contract.ts";
import { safeRequestId, traceCarrierHeadersFrom } from "../../../../packages/observability/src/index.ts";

export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ path: string[] }> };

export function GET(request: Request, context: RouteContext) {
  return proxy(request, context);
}

export function POST(request: Request, context: RouteContext) {
  return proxy(request, context);
}

export function PUT(request: Request, context: RouteContext) {
  return proxy(request, context);
}

export function PATCH(request: Request, context: RouteContext) {
  return proxy(request, context);
}

function validStatusQuery(query: URLSearchParams) {
  for (const [key, value] of query) {
    if (query.getAll(key).length !== 1) return false;
    if (key === "expectedVersion") {
      if (!/^[1-9][0-9]*$/u.test(value) || !Number.isSafeInteger(Number(value))) return false;
    } else if (key !== "requestId" || safeRequestId(value) !== value) return false;
  }
  return true;
}

// The control API treats an omitted query version as a create. Never silently
// discard a caller's concurrency check or request ID inside the record itself.
function validStatusBody(body: string) {
  try {
    const record: unknown = JSON.parse(body);
    return record !== null && typeof record === "object" && !Array.isArray(record) &&
      !("expectedVersion" in record || "version" in record || "requestId" in record);
  } catch {
    return false;
  }
}

async function proxy(request: Request, context: RouteContext) {
  let forwarded=false;
  try {
    const session = await authenticatePlatformPortalRequest(request);
    const { path } = await context.params;
    const normalizedPath = path.join("/");
    const incomingUrl = new URL(request.url);
    const management = /^(?:status|settings\/registry)(?:\/|$)/u.test(normalizedPath);
    // The catch-all receives decoded parameters. An escaped slash must not manufacture a route.
    if (!allowedPlatformProxyRoute(request.method, normalizedPath) ||
        (management && incomingUrl.pathname !== `/api/platform-console/${normalizedPath}`)) {
      return Response.json({ error: "Platform operation is not available" }, { status: 404 });
    }
    const configuration = controlApiConfiguration();
    const target = new URL(`/platform/v1/${normalizedPath}`, configuration.baseUrl);
    if (incomingUrl.search.length > 1_024) {
      return Response.json({ error: "Platform query is too large" }, { status: 400 });
    }
    const statusWrite = management && request.method === "POST";
    if (management && (statusWrite ? !validStatusQuery(incomingUrl.searchParams) : incomingUrl.search !== "")) {
      return Response.json({ error: "Invalid platform query" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    const transitionReview = /^operations\/tenants\/[^/]+\/meta\/account-transitions(?:\/|$)/u.test(normalizedPath);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
    if (transitionReview) {
      const scope = await platformOperatorRecoveryScope(platformOidcConfiguration().issuer, session.subject);
      if (request.headers.get("x-wasalx-platform-recovery-scope") !== scope) return Response.json({ error: "Platform operator context changed" }, { status: 403, headers: { "cache-control": "no-store" } });
      const keys = [...incomingUrl.searchParams.keys()];
      // The plan list takes one page cursor; a plan review takes one original request key. Nothing else passes.
      const allowedKey = normalizedPath.endsWith("/review") ? "requestKey" : normalizedPath.endsWith("/account-transitions") ? "cursor" : null;
      if (keys.length && (request.method !== "GET" || !allowedKey || keys.length !== 1 || keys[0] !== allowedKey || !uuid.test(incomingUrl.searchParams.get(allowedKey) ?? ""))) return Response.json({ error: "Invalid review query" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
    target.search = incomingUrl.search;
    let body: string | undefined;
    if (!["GET", "HEAD"].includes(request.method)) {
      const isStatement = /^meta-costs\/tenants\/[0-9a-f-]{36}\/statements(?:\/[0-9a-f-]{36}\/(?:review|preview|publish|reconcile-source|privacy-review))?$/iu.test(normalizedPath);
      const bytes = await readBoundedBody(request, isStatement ? 524_288 : 65_536, 30_000);
      try { body = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { return Response.json({ error: "Request text is invalid" }, { status: 400, headers: { "cache-control": "no-store" } }); }
      if (statusWrite && !validStatusBody(body)) {
        return Response.json({ error: "Invalid status record" }, { status: 400, headers: { "cache-control": "no-store" } });
      }
      if (transitionReview) {
        if (!uuid.test(request.headers.get("idempotency-key") ?? "")) return Response.json({ error: "Review request key is required" }, { status: 400, headers: { "cache-control": "no-store" } });
        let input: unknown;
        try { input = JSON.parse(body); }
        catch { return Response.json({ error: "Invalid review body" }, { status: 400, headers: { "cache-control": "no-store" } }); }
        const segments = normalizedPath.split("/");
        const action = (segments.at(-1) === "resolve" ? segments.at(-2)! : segments.at(-1)!).toUpperCase() as MetaTransitionOperatorAction;
        const parsed = parseMetaTransitionOperatorRequest(action, input);
        if (!parsed) return Response.json({ error: "Invalid review body" }, { status: 400, headers: { "cache-control": "no-store" } });
        body = JSON.stringify(parsed);
      }
    }
    const idempotencyKey = request.headers.get("idempotency-key");
    const telemetryHeaders = traceCarrierHeadersFrom({
      traceparent: request.headers.get("traceparent") ?? undefined,
      tracestate: request.headers.get("tracestate") ?? undefined,
      requestId: request.headers.get("x-request-id") ?? undefined,
    });
    forwarded=true;
    const response = await fetch(target, {
      method: request.method,
      headers: {
        authorization: `Bearer ${session.accessToken}`,
        accept: "application/json",
        ...telemetryHeaders,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
      },
      body,
      redirect: "error",
      // Connecting ZATCA takes five answers from its service.
      signal: AbortSignal.timeout(normalizedPath === "billing/zatca" ? 170_000 : 15_000),
    });
    const contentType =
      response.headers.get("content-type") ?? "application/json";
    const isCsv =
      contentType.split(";", 1)[0]?.trim().toLowerCase() === "text/csv";
    const isStatementResponse =
      /^meta-costs\/tenants\/[0-9a-f-]{36}\/statements(?:\/|$)/iu.test(
        normalizedPath,
      );
    let responseBody: string | ArrayBuffer;
    if (contentType === "application/pdf") {
      responseBody = await response.arrayBuffer();
    } else if (isCsv || isStatementResponse) {
      const bytes = isStatementResponse
        ? await readBoundedBody(response, 10_485_760, 15_000)
        : await response.arrayBuffer();
      responseBody = isCsv
        ? decodeCsv(bytes, isStatementResponse)
        : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } else {
      responseBody = await response.text();
    }
    return new Response(responseBody || null, {
      status: response.status,
      headers: {
        "content-type": contentType,
        "cache-control": "no-store",
        ...(telemetryHeaders["x-request-id"] ? { "x-request-id": telemetryHeaders["x-request-id"] } : {}),
      },
    });
  } catch (error) {
    if (forwarded) return Response.json({ error: "Platform response is unavailable; reconcile the original operation" }, { status: 502, headers: { "cache-control": "no-store" } });
    if (error instanceof BoundedBodyError) return Response.json({ error: error.message }, { status: error.status, headers: { "cache-control": "no-store" } });
    return platformAuthErrorResponse(error);
  }
}

function controlApiConfiguration() {
  const raw = process.env.CONTROL_API_URL;
  if (!raw) throw new Error("CONTROL_API_URL is required");
  const baseUrl = new URL(raw);
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  return { baseUrl };
}
