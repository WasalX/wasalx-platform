import { NextResponse } from "next/server";
import { LIST_CURSOR_HEADER } from "../../../packages/core/src/list-page.ts";
import { CONNECTION_NAME_ERROR, connectionNameProblem } from "../../../packages/core/src/operator-field-rules.ts";
import { isControlPlaneBackend } from "../../../lib/backend";
import { createConnection, getConnectionsPage } from "../../../lib/data";
import { listQuery } from "../../../lib/list-page.ts";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../lib/request-auth";

export async function GET(request: Request) {
  try {
    await authenticatePortalRequest(request, "connection:read");
    const page = await getConnectionsPage(listQuery(new URL(request.url).searchParams));
    const headers = new Headers({ "cache-control": "private, no-store" });
    if (page.next_cursor) headers.set(LIST_CURSOR_HEADER, page.next_cursor);
    return NextResponse.json({ data: page.items }, { headers });
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const principal = await authenticatePortalRequest(
      request,
      "connection:write",
    );
    const body = (await request.json()) as {
      provider?: string;
      name?: string;
      engine?: unknown;
      disclosureAccepted?: boolean;
      disclosureVersion?: string;
      accessToken?: string;
      phoneNumberId?: string;
      wabaId?: string;
      eligibilityAccepted?: boolean;
      eligibilityVersion?: string;
    };
    if (typeof body.name !== "string" || connectionNameProblem(body.name) !== null) {
      return NextResponse.json({ code: CONNECTION_NAME_ERROR.code }, { status: 400 });
    }
    const provider = body.provider?.toUpperCase();
    if (provider !== "WAHA" && provider !== "META") {
      return NextResponse.json(
        { error: "Provider must be WAHA or META" },
        { status: 400 },
      );
    }
    const requestedEngine =
      body.engine === undefined
        ? "GOWS"
        : typeof body.engine === "string"
          ? body.engine.toUpperCase()
          : "";
    let wahaEngine: "GOWS" | undefined;
    if (provider === "WAHA") {
      if (requestedEngine !== "GOWS") {
        return NextResponse.json(
          { error: "Only the qualified GOWS engine is available for new connections" },
          { status: 400 },
        );
      }
      wahaEngine = requestedEngine;
    } else if (body.engine !== undefined) {
      return NextResponse.json(
        { error: "WAHA engine selection is not valid for a Meta connection" },
        { status: 400 },
      );
    }
    if (provider === "WAHA" && !body.disclosureAccepted) {
      return NextResponse.json(
        { error: "The linked-device disclosure must be accepted" },
        { status: 400 },
      );
    }
    if (provider === "META") {
      if (!isControlPlaneBackend()) {
        return NextResponse.json(
          { error: "Official Meta connections require the managed service." },
          { status: 503 },
        );
      }
      if (
        !body.accessToken ||
        !/^\d{5,32}$/u.test(body.phoneNumberId ?? "") ||
        !/^\d{5,32}$/u.test(body.wabaId ?? "")
      ) {
        return NextResponse.json(
          { error: "Meta access token, phone-number ID, and WABA ID are required." },
          { status: 400 },
        );
      }
    }
    const result = await createConnection(
      {
        provider,
        name: body.name.trim(),
        engine: wahaEngine,
        disclosureAccepted: body.disclosureAccepted,
        disclosureVersion: body.disclosureVersion,
        accessToken: provider === "META" ? body.accessToken : undefined,
        phoneNumberId: provider === "META" ? body.phoneNumberId : undefined,
        wabaId: provider === "META" ? body.wabaId : undefined,
        eligibilityAccepted: provider === "META" ? body.eligibilityAccepted : undefined,
        eligibilityVersion: provider === "META" ? body.eligibilityVersion : undefined,
      },
      principal.displayName,
      request.headers.get("idempotency-key") ?? undefined,
    );
    return NextResponse.json(result, { status: 202 });
  } catch (error) {
    return authErrorResponse(error);
  }
}
