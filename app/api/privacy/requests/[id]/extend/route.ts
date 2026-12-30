import { NextResponse } from "next/server";
import {
  isControlPlaneBackend,
  isFixtureBackend,
} from "../../../../../../lib/backend";
import { extendPrivacyRequest } from "../../../../../../lib/control-plane-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
  requirePermission,
} from "../../../../../../lib/request-auth";

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const principal = await authenticatePortalRequest(
      request,
      "privacy:correction",
    );
    requirePermission(principal, "privacy:correction");
    const { id } = await context.params;
    const body = (await request.json()) as Record<string, unknown>;
    const idempotencyKey = request.headers.get("idempotency-key") ?? "";
    if (isFixtureBackend())
      return NextResponse.json(
        await (
          await import("../../../../../../lib/fixture-data")
        ).extendPrivacyRequest(id, body, idempotencyKey, principal.displayName),
      );
    if (!isControlPlaneBackend())
      return NextResponse.json(
        { error: "Privacy lifecycle requires the managed service" },
        { status: 503 },
      );
    return NextResponse.json(
      await extendPrivacyRequest(
        id,
        body as { extensionDays: number; reason: string },
        idempotencyKey,
      ),
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
