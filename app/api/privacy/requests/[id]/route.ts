import { NextResponse } from "next/server";
import { isControlPlaneBackend, isFixtureBackend } from "../../../../../lib/backend";
import { getPrivacyRequest } from "../../../../../lib/control-plane-data";
import { authenticatePortalRequest, authErrorResponse, can } from "../../../../../lib/request-auth";

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const principal = await authenticatePortalRequest(request, "privacy:read");
    const { id } = await context.params;
    const headers = { "cache-control": "private, no-store" };
    if (isFixtureBackend()) {
      const fixture = await import("../../../../../lib/fixture-data");
      return NextResponse.json(await fixture.getPrivacyRequest(id, can(principal.role, "privacy:correction")), { headers });
    }
    if (!isControlPlaneBackend()) {
      return NextResponse.json({ error: "Privacy lifecycle requires the managed service" }, { status: 503 });
    }
    return NextResponse.json(await getPrivacyRequest(id), { headers });
  } catch (error) {
    return authErrorResponse(error);
  }
}
