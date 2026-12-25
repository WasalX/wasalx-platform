import { NextResponse } from "next/server";
import {
  getWorkspaceLogo,
  removeWorkspaceLogo,
  saveWorkspaceLogo,
} from "../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

const NO_STORE = { "cache-control": "private, no-store" };

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "connection:read");
    const logo = await getWorkspaceLogo();
    const current = new URL(request.url).searchParams.get("v") === logo.sha256;
    return new Response(new Uint8Array(Buffer.from(logo.image, "base64")), {
      headers: {
        "content-type": "image/png",
        "x-content-type-options": "nosniff",
        // The address names the exact picture, so a browser may keep it.
        "cache-control": current
          ? "private, max-age=31536000, immutable"
          : "private, no-store",
      },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function PUT(request: Request) {
  try {
    await authenticatePortalRequest(request, "settings:write");
    const { image } = (await request.json()) as { image?: unknown };
    return NextResponse.json(await saveWorkspaceLogo(image), {
      headers: NO_STORE,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function DELETE(request: Request) {
  try {
    await authenticatePortalRequest(request, "settings:write");
    return NextResponse.json(await removeWorkspaceLogo(), {
      headers: NO_STORE,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
