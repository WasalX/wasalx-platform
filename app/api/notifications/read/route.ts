import { NextResponse } from "next/server";
import { markNotificationsRead } from "../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

export async function POST(request: Request) {
  try {
    await authenticatePortalRequest(request, "notification:own");
    return NextResponse.json(
      await markNotificationsRead(
        (await request.json()) as Record<string, unknown>,
      ),
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
