import { getReviewItems } from "../../../lib/data";
import { listPageResponse, listQuery } from "../../../lib/list-page.ts";
import { authenticatePortalRequest, authErrorResponse } from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "review:read");
    const params = new URL(request.url).searchParams;
    return listPageResponse(await getReviewItems(listQuery(params), params.get("state") ?? undefined));
  } catch (error) {
    return authErrorResponse(error);
  }
}
