import { NextResponse } from "next/server";
import {
  getNotificationPreferences,
  updateNotificationPreference,
} from "../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

const NO_STORE = { "cache-control": "private, no-store" };

/** `preferences` is null where alerts are not stored, such as in the preview workspace. */
export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "notification:own");
    return NextResponse.json(
      { preferences: await getNotificationPreferences() },
      { headers: NO_STORE },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    await authenticatePortalRequest(request, "notification:own");
    return NextResponse.json(
      await updateNotificationPreference(
        (await request.json()) as Record<string, unknown>,
      ),
      { headers: NO_STORE },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
