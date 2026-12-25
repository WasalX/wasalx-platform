import { isControlPlaneBackend } from "../../../../lib/backend";
import { readBoundedJson } from "../../../../lib/bounded-json";
import {
  ControlPlaneError,
  messageTemplatesPortalRequest,
} from "../../../../lib/control-plane-data";
import { authenticatePortalRequest } from "../../../../lib/request-auth";

type Context = { params: Promise<{ path?: string[] }> };

const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);
const reply = (body: unknown, status = 200) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store", Pragma: "no-cache" },
  });

/** Which request each address accepts. The service checks the template itself. */
function allowed(method: string, path: string[]) {
  if (!path.length) return method === "GET" || method === "POST";
  if (!uuid(path[0])) return false;
  if (path.length === 1) return method === "PUT" || method === "DELETE";
  return (
    path.length === 2 &&
    method === "POST" &&
    ["submit", "check"].includes(path[1]!)
  );
}

async function route(request: Request, context: Context) {
  try {
    const { method } = request;
    const principal = await authenticatePortalRequest(
      request,
      method === "GET" ? "connection:read" : "connection:write",
    );
    const { path = [] } = await context.params;
    if (!allowed(method, path)) return reply({ code: "NOT_FOUND" }, 404);
    const cursor = new URL(request.url).searchParams.get("cursor");
    if (cursor !== null && (method !== "GET" || !uuid(cursor)))
      return reply({ code: "VALIDATION_ERROR" }, 400);
    if (!isControlPlaneBackend())
      return method === "GET"
        ? reply({ numbers: [], items: [], next_cursor: null })
        : reply({ code: "TEMPLATE_UNAVAILABLE" }, 501);
    let body: unknown;
    if (method === "POST" || method === "PUT") {
      try {
        body = await readBoundedJson(
          new Response(request.body, { headers: request.headers }),
          65_536,
        );
      } catch {
        return reply({ code: "VALIDATION_ERROR" }, 400);
      }
    }
    return reply(
      await messageTemplatesPortalRequest(
        principal,
        path.join("/"),
        method,
        body,
        cursor ?? undefined,
      ),
    );
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status;
    const code =
      error instanceof ControlPlaneError &&
      /^TEMPLATE_[A-Z_]{1,48}$/u.test(error.code ?? "")
        ? error.code
        : status === 401
          ? "AUTHENTICATION_REQUIRED"
          : "TEMPLATE_UNAVAILABLE";
    return reply(
      { code },
      typeof status === "number" && status >= 400 && status <= 599
        ? status
        : 503,
    );
  }
}

export const GET = route;
export const POST = route;
export const PUT = route;
export const DELETE = route;
