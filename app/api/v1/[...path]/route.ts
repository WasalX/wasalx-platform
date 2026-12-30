import { traceCarrierHeadersFrom } from "@wasalx/observability";
import { isControlPlaneBackend } from "../../../../lib/backend";
import { readBoundedBody } from "../../../../lib/bounded-json";
import { portalPublicOrigin } from "../../../../lib/portal-session";
import {
  API_OPERATIONS,
  openApiDocument,
} from "../../../../packages/core/src/developer-api";

const headers = { "cache-control": "no-store" };
const problem = (status: number, message: string) =>
  Response.json({ statusCode: status, message }, { status, headers });

/**
 * The customer API at the portal's own address. It passes on the API key and nothing else:
 * a portal cookie never opens it, and the service reads the workspace from the key.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ path: string[] }> },
) {
  const path = `/api/v1/${(await context.params).path.join("/")}`;
  const incoming = new URL(request.url);
  if (path === "/api/v1/openapi.json")
    return Response.json(
      openApiDocument(
        isControlPlaneBackend() ? portalPublicOrigin() : incoming.origin,
      ),
      {
        headers: { "cache-control": "public, max-age=300" },
      },
    );
  if (!API_OPERATIONS.some((operation) => operation.path === path))
    return problem(404, "Not found");
  const base = process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if (!isControlPlaneBackend() || !base)
    return problem(503, "The API needs a connected workspace");
  if (incoming.search.length > 1_024)
    return problem(400, "The query is too long");
  try {
    const response = await fetch(`${base}${path}${incoming.search}`, {
      headers: {
        ...traceCarrierHeadersFrom({
          traceparent: request.headers.get("traceparent") ?? undefined,
          tracestate: request.headers.get("tracestate") ?? undefined,
          requestId: request.headers.get("x-request-id") ?? undefined,
        }),
        accept: "application/json",
        authorization: request.headers.get("authorization") ?? "",
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    const body = await readBoundedBody(response, 4 * 1024 * 1024, 15_000);
    const retryAfter = response.headers.get("retry-after");
    return new Response(body as BodyInit, {
      status: response.status,
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(retryAfter ? { "retry-after": retryAfter } : {}),
      },
    });
  } catch {
    return problem(502, "The service did not answer. Try again.");
  }
}
