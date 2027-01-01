import { NextResponse } from "next/server";
import { isControlPlaneBackend } from "../../../lib/backend";
import {
  acknowledgeStatusNotice,
  getStatusNotices,
} from "../../../lib/status-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

const NO_STORE = { "cache-control": "private, no-store" } as const;

export async function GET(request: Request) {
  try {
    const principal = await authenticatePortalRequest(request, "release:read");
    if (!isControlPlaneBackend()) {
      return NextResponse.json(
        { items: [], nextCursor: null },
        { headers: NO_STORE },
      );
    }
    const cursor = new URL(request.url).searchParams.get("cursor");
    return NextResponse.json(await getStatusNotices(cursor, principal), {
      headers: NO_STORE,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const principal = await authenticatePortalRequest(request, "release:read");
    if (!isControlPlaneBackend()) {
      return NextResponse.json(
        { error: "Status notices require the persistent backend." },
        { status: 501, headers: NO_STORE },
      );
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: "Status notice ID is invalid" },
        { status: 400, headers: NO_STORE },
      );
    }
    const id =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as { id?: unknown }).id
        : undefined;
    if (typeof id !== "string")
      return NextResponse.json(
        { error: "Status notice ID is invalid" },
        { status: 400, headers: NO_STORE },
      );
    return NextResponse.json(await acknowledgeStatusNotice(id, principal), {
      headers: NO_STORE,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
