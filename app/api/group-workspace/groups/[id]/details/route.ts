import { NextResponse } from "next/server";
import { updateGroupDetails } from "../../../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../../../lib/request-auth";

export async function PUT(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const principal = await authenticatePortalRequest(request, "group:write");
    const { id } = await context.params;
    return NextResponse.json(
      await updateGroupDetails(
        id,
        (await request.json()) as Record<string, unknown>,
        principal.displayName,
      ),
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
