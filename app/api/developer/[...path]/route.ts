import { readOptionalJsonObject } from "../../../../lib/bounded-json";
import { developerRequest } from "../../../../lib/data";
import {
  isDeveloperRoute,
  type DeveloperMethod,
} from "../../../../lib/developer-contract";
import { listPageResponse, listQuery } from "../../../../lib/list-page";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";
import type { ListPage } from "../../../../packages/core/src/list-page";

type RouteContext = { params: Promise<{ path: string[] }> };
const headers = { "cache-control": "private, no-store" };

async function handle(request: Request, context: RouteContext) {
  try {
    const method = request.method as DeveloperMethod;
    await authenticatePortalRequest(
      request,
      method === "GET" ? "developer:read" : "developer:write",
    );
    const path = (await context.params).path.join("/");
    if (!isDeveloperRoute(method, path))
      return Response.json({ error: "Not found" }, { status: 404, headers });
    const body =
      method === "GET" ? undefined : await readOptionalJsonObject(request);
    const params = new URL(request.url).searchParams;
    const query = listQuery(params);
    if (method === "GET" && path.endsWith("/deliveries") && params.has("state")) {
      if (params.getAll("state").length !== 1)
        return Response.json({ error: "Invalid state" }, { status: 400, headers });
      query.state = params.get("state")!;
    }
    const result = await developerRequest(
      method,
      path,
      query,
      body,
    );
    return method === "GET"
      ? listPageResponse(result as ListPage<unknown>)
      : Response.json(result, { headers, status: path.endsWith("/replay") ? 202 : 200 });
  } catch (error) {
    return authErrorResponse(error, { request, headers });
  }
}

export { handle as GET, handle as POST, handle as PATCH, handle as DELETE };
