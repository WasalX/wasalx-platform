import { isControlPlaneBackend } from "../../../../lib/backend";
import { readBoundedJson } from "../../../../lib/bounded-json";
import { requestProviderPing } from "../../../../lib/control-plane-data";
import { pingOrigin, pingResult } from "../../../../lib/provider-ping";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

const headers = { "Cache-Control": "no-store" };

function failure(status: number) {
  return Response.json(
    { error: "Provider check failed." },
    { status, headers },
  );
}

export async function POST(request: Request) {
  try {
    const principal = await authenticatePortalRequest(
      request,
      "connection:write",
    );
    if (!isControlPlaneBackend()) return failure(503);
    let input: unknown;
    try {
      input = await readBoundedJson(
        new Response(request.body, { headers: request.headers }),
        16_384,
      );
    } catch {
      return failure(400);
    }
    const url = pingOrigin(input);
    if (!url) return failure(400);
    const result = pingResult.safeParse(
      await requestProviderPing(principal, url),
    );
    if (!result.success) return failure(502);
    return Response.json(result.data, { headers });
  } catch (error) {
    // Even a typed upstream error can include untrusted provider details.
    const { status } = authErrorResponse(error, { request, headers });
    return failure([400, 401, 403, 429, 502].includes(status) ? status : 503);
  }
}
