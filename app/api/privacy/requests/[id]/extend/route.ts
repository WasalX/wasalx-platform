import { NextResponse } from "next/server";
import {
  isControlPlaneBackend,
  isFixtureBackend,
} from "../../../../../../lib/backend";
import { BoundedBodyError, readOptionalJsonObject } from "../../../../../../lib/bounded-json";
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
    const { extensionDays, reason } = await readOptionalJsonObject(request);
    if (typeof extensionDays !== "number" || typeof reason !== "string")
      throw new BoundedBodyError(400, "Expected extension days and reason");
    const body = { extensionDays, reason };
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
        body,
        idempotencyKey,
      ),
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
