import { NextResponse } from "next/server";
import { getDashboardData } from "../../../lib/data";
import { getTenantHealth } from "../../../lib/control-plane-data";
import { isControlPlaneBackend } from "../../../lib/backend";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "connection:read");
    const health = isControlPlaneBackend()
      ? await getTenantHealth()
      : ((
          (await getDashboardData("home")) as {
            health?: Record<string, unknown>;
          }
        ).health ?? {});
    return NextResponse.json(health, {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
