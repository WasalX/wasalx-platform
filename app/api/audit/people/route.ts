import { getAuditPeople } from "../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "audit:read");
    return Response.json(await getAuditPeople(), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    try {
      return authErrorResponse(error);
    } catch {
      return Response.json(
        { error: "People could not be loaded" },
        { status: 502, headers: { "cache-control": "private, no-store" } },
      );
    }
  }
}
