import { getReleases } from "../../../lib/data";
import { listPageResponse, listQuery } from "../../../lib/list-page.ts";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "release:read");
    return listPageResponse(
      await getReleases(listQuery(new URL(request.url).searchParams)),
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
