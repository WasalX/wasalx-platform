import { NextResponse } from "next/server";
import { getDeliveries } from "../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "delivery:read");
    const url = new URL(request.url);
    const before = url.searchParams.get("before") ?? undefined;
    const limitValue = url.searchParams.get("limit");
    const limit = limitValue === null ? undefined : Number(limitValue);
    return NextResponse.json(await getDeliveries({ before, limit }), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
