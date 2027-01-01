import { getConnectionCatalogTotals } from "../../../../lib/data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";
import { ConnectionCatalogSchema } from "../../../../packages/core/src/messaging-contract";

const headers = { "cache-control": "private, no-store" };

export async function GET(request: Request) {
  try {
    const principal = await authenticatePortalRequest(
      request,
      "connection:read",
    );
    const result = ConnectionCatalogSchema.safeParse(
      await getConnectionCatalogTotals(principal),
    );
    if (!result.success)
      return Response.json(
        { error: "Invalid connection catalog" },
        { status: 502, headers },
      );
    return Response.json({ data: result.data }, { headers });
  } catch (error) {
    return authErrorResponse(error, { request, headers });
  }
}
