import { getReviewSummary } from "../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "review:read");
    const headers = { "cache-control": "private, no-store" };
    return Response.json(await getReviewSummary(), { headers });
  } catch (error) {
    return authErrorResponse(error);
  }
}
