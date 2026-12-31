import { traceCarrierHeadersFrom } from "@wasalx/observability";
import { isControlPlaneBackend } from "../../../../lib/backend";
import {
  BoundedBodyError,
  readBoundedBody,
} from "../../../../lib/bounded-json";
import { portalPublicOrigin } from "../../../../lib/portal-session";
import {
  API_VERSION,
  isApiRoute,
  openApiDocument,
} from "../../../../packages/core/src/developer-api";

const headers = { "cache-control": "no-store" };
const problem = (status: number, message: string) =>
  Response.json({ statusCode: status, message }, { status, headers });

/**
 * The customer API at the portal's own address. It passes on the API key and nothing else:
 * a portal cookie never opens it, and the service reads the workspace from the key.
 */
async function proxy(
  method: "GET" | "POST",
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const path = `/api/v1/${(await context.params).path.join("/")}`;
  const incoming = new URL(request.url);
  if (method === "GET" && path === "/api/v1/openapi.json")
    return Response.json(
      openApiDocument(
        isControlPlaneBackend() ? portalPublicOrigin() : incoming.origin,
      ),
      {
        headers: {
          "cache-control": "public, max-age=300",
          "x-api-version": API_VERSION,
        },
      },
    );
  if (!isApiRoute(method, path)) return problem(404, "Not found");
  const base = process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if (!isControlPlaneBackend() || !base)
    return problem(503, "The API needs a connected workspace");
  if (incoming.search.length > 1_024)
    return problem(400, "The query is too long");
  try {
    let body: string | undefined;
    if (method === "POST") {
      try {
        body = new TextDecoder().decode(
          await readBoundedBody(request, 256 * 1024, 15_000),
        );
      } catch (error) {
        if (error instanceof BoundedBodyError)
          return problem(error.status, error.message);
        throw error;
      }
    }
    const response = await fetch(`${base}${path}${incoming.search}`, {
      method,
      ...(body ? { body } : {}),
      headers: {
        ...traceCarrierHeadersFrom({
          traceparent: request.headers.get("traceparent") ?? undefined,
          tracestate: request.headers.get("tracestate") ?? undefined,
          requestId: request.headers.get("x-request-id") ?? undefined,
        }),
        accept: "application/json",
        ...(body
          ? {
              "content-type":
                request.headers.get("content-type") ?? "application/json",
            }
          : {}),
        authorization: request.headers.get("authorization") ?? "",
        ...(request.headers.get("idempotency-key")
          ? { "idempotency-key": request.headers.get("idempotency-key")! }
          : {}),
        ...(request.headers.get("x-api-version")
          ? { "x-api-version": request.headers.get("x-api-version")! }
          : {}),
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const responseBody = await readBoundedBody(
      response,
      4 * 1024 * 1024,
      15_000,
    );
    const retryAfter = response.headers.get("retry-after");
    return new Response(responseBody as BodyInit, {
      status: response.status,
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(retryAfter ? { "retry-after": retryAfter } : {}),
        ...(response.headers.get("x-api-version")
          ? { "x-api-version": response.headers.get("x-api-version")! }
          : {}),
        ...(response.headers.get("deprecation")
          ? { deprecation: response.headers.get("deprecation")! }
          : {}),
        ...(response.headers.get("sunset")
          ? { sunset: response.headers.get("sunset")! }
          : {}),
      },
    });
  } catch {
    return problem(502, "The service did not answer. Try again.");
  }
}

export function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy("GET", request, context);
}

export function POST(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  return proxy("POST", request, context);
}
