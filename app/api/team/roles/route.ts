import {
  getCustomRoles,
  saveCustomRole,
} from "../../../../lib/control-plane-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

const headers = { "cache-control": "private, no-store" };

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "team:write");
    const cursor = new URL(request.url).searchParams.get("cursor");
    return Response.json(await getCustomRoles(cursor ?? undefined), {
      headers,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    await authenticatePortalRequest(request, "team:write");
    const body = (await request.json()) as Record<string, unknown> | null;
    if (body?.action !== "create" && body?.action !== "assign")
      return Response.json(
        { code: "INVALID_ACTION" },
        { status: 400, headers },
      );
    return Response.json(await saveCustomRole(body), { headers });
  } catch (error) {
    return authErrorResponse(error);
  }
}
