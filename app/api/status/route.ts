import { NextResponse } from "next/server";
import {
  acknowledgeStatusNotice,
  getStatusNotices,
} from "../../../lib/status-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "release:read");
    const cursor = new URL(request.url).searchParams.get("cursor");
    return NextResponse.json(await getStatusNotices(cursor), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    await authenticatePortalRequest(request, "release:read");
    const body = (await request.json()) as { id?: unknown };
    if (typeof body.id !== "string")
      return NextResponse.json(
        { error: "Status notice ID is invalid" },
        { status: 400 },
      );
    return NextResponse.json(await acknowledgeStatusNotice(body.id), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
