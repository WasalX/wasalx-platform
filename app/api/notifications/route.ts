import { NextResponse } from "next/server";
import { getNotifications } from "../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

/** `notifications` is null where alerts are not stored, such as in the preview workspace. */
export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "notification:own");
    const cursor = new URL(request.url).searchParams.get("cursor");
    return NextResponse.json(
      { notifications: await getNotifications(cursor) },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
