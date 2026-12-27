import { NextResponse } from "next/server";
import { DASHBOARD_VIEW_HEADER, dashboardScope } from "../../../lib/dashboard-scope.ts";
import { getDashboardData } from "../../../lib/data";
import { authenticatePortalRequest, authErrorResponse } from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request);
    const view = request.headers.get(DASHBOARD_VIEW_HEADER);
    return NextResponse.json(
      { data: await getDashboardData(view === null ? "full" : dashboardScope(view)) },
      { headers: { "cache-control": "private, no-store" } },
    );
  } catch (error) {
    return authErrorResponse(error);
  }
}
