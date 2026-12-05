import { NextResponse } from "next/server";
import { workspaceAccess } from "../../../../lib/data";
import { listQuery } from "../../../../lib/list-page.ts";
import { authenticatePortalRequest, authErrorResponse } from "../../../../lib/request-auth";

const headers = { "cache-control": "private, no-store" };
export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const userId = params.get("userId");
    await authenticatePortalRequest(request, userId ? "team:write" : "team:read");
    const query = listQuery(params);
    return NextResponse.json(await workspaceAccess(userId ? { action: "candidates", userId, ...query } : { action: "status", ...query }), { headers });
  } catch (error) { return authErrorResponse(error); }
}
export async function POST(request: Request) {
  try {
    await authenticatePortalRequest(request, "team:write");
    const body = await request.json() as Record<string, unknown>;
    return NextResponse.json(await workspaceAccess(body), { headers });
  } catch (error) { return authErrorResponse(error); }
}
