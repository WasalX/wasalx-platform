import { NextResponse } from "next/server";
import { LIST_CURSOR_HEADER } from "../../../packages/core/src/list-page.ts";
import { isControlPlaneBackend } from "../../../lib/backend.ts";
import { discoverOidcMemberships } from "../../../lib/oidc.ts";
import {
  getPortalSessionFromRequest,
  PortalSessionError,
} from "../../../lib/portal-session.ts";
import { authErrorResponse } from "../../../lib/request-auth.ts";

export async function GET(request: Request) {
  if (!isControlPlaneBackend()) return noStore({ error: "Not found" }, 404);
  try {
    const session = await getPortalSessionFromRequest(request);
    const cursor = new URL(request.url).searchParams.get("cursor") ?? undefined;
    const discovery = await discoverOidcMemberships(session.accessToken, {
      cursor,
      currentTenantId: session.tenantId,
    });
    if (discovery.subject !== session.subject)
      throw new PortalSessionError("OIDC token subject validation failed");
    if (!cursor && !discovery.tenants.some((tenant) => tenant.id === session.tenantId))
      throw new PortalSessionError("Access to this workspace has been revoked", 403);
    return noStore({
      data: discovery.tenants.map(({ id, name, slug, role }) => ({
        id,
        name,
        slug,
        role,
        current: id === session.tenantId,
      })),
    }, 200, discovery.nextCursor);
  } catch (error) {
    const response = authErrorResponse(error);
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
}

function noStore(body: unknown, status = 200, nextCursor?: string | null) {
  const headers = new Headers({ "cache-control": "private, no-store" });
  if (nextCursor) headers.set(LIST_CURSOR_HEADER, nextCursor);
  return NextResponse.json(body, { status, headers });
}
