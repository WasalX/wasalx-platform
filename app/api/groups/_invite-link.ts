import { isControlPlaneBackend } from "../../../lib/backend";
import { groupInviteRequest } from "../../../lib/control-plane-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

type RouteContext = { params: Promise<{ id: string }> };

export async function groupInviteRoute(
  request: Request,
  context: RouteContext,
  action: "capability" | "read" | "reset",
) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    await authenticatePortalRequest(request, "group:write");
    if (!isControlPlaneBackend()) {
      if (action === "capability") {
        return Response.json({ supported: false, eligible: false }, { headers });
      }
      return Response.json(
        { error: "Group invite links are unavailable in this environment." },
        { status: 501, headers },
      );
    }
    const key = request.headers.get("idempotency-key");
    if (action === "reset" && !key) {
      return Response.json(
        { error: "A valid Idempotency-Key header is required." },
        { status: 400, headers },
      );
    }
    const { id } = await context.params;
    return Response.json(
      await groupInviteRequest(id, action, key ?? undefined),
      { headers },
    );
  } catch (error) {
    const response = authErrorResponse(error);
    response.headers.set("Cache-Control", headers["Cache-Control"]);
    return response;
  }
}
