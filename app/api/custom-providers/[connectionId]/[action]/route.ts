import { isControlPlaneBackend } from "../../../../../lib/backend";
import {
  BoundedBodyError,
  readBoundedJson,
} from "../../../../../lib/bounded-json";
import {
  ControlPlaneError,
  requestProviderLifecycle,
} from "../../../../../lib/control-plane-data";
import { PortalSessionError } from "../../../../../lib/portal-session";
import {
  providerJsonBytes,
  providerOperation,
  providerResult,
  type ProviderParams,
  type ProviderOperation,
} from "../../../../../lib/provider-lifecycle";
import {
  authenticatePortalRequest,
  AuthenticationError,
  AuthorizationError,
  RequestSecurityError,
} from "../../../../../lib/request-auth";

const headers = { "Cache-Control": "no-store" };
const codes = new Map([
  [400, "INVALID_REQUEST"],
  [401, "UNAUTHENTICATED"],
  [403, "FORBIDDEN"],
  [404, "NOT_FOUND"],
  [409, "VERSION_CONFLICT"],
  [413, "PAYLOAD_TOO_LARGE"],
  [429, "RATE_LIMITED"],
  [502, "INVALID_RESPONSE"],
  [503, "SERVICE_UNAVAILABLE"],
]);

function failure(status: number) {
  const code = codes.get(status);
  return Response.json(
    { code: code ?? "SERVICE_UNAVAILABLE" },
    {
      status: code ? status : 503,
      headers,
    },
  );
}

type Context = { params: Promise<ProviderParams> };

async function handle(request: Request, context: Context) {
  try {
    if (!isControlPlaneBackend()) return failure(503);
    const principal = await authenticatePortalRequest(
      request,
      "connection:write",
    );
    const params = await context.params;
    let operation: ProviderOperation | null;
    try {
      operation = await providerOperation(request, params, principal.tenantId);
    } catch (error) {
      return failure(
        (error instanceof BoundedBodyError && error.status === 413) ||
          Number(request.headers.get("content-length")) > providerJsonBytes
          ? 413
          : 400,
      );
    }
    if (!operation) return failure(400);

    const response = await requestProviderLifecycle(principal, operation);
    if (response.status !== 200) {
      // Status is sufficient. Never decode a rejected command or error detail.
      void response.body?.cancel().catch(() => undefined);
      return failure(response.ok ? 502 : response.status);
    }
    const input = await readBoundedJson(response, providerJsonBytes).catch(
      () => null,
    );
    const result = providerResult(operation, input);
    return result ? Response.json(result, { headers }) : failure(502);
  } catch (error) {
    if (
      error instanceof AuthenticationError ||
      error instanceof AuthorizationError ||
      error instanceof RequestSecurityError ||
      error instanceof PortalSessionError ||
      error instanceof ControlPlaneError
    )
      return failure(error.status);
    return failure(503);
  }
}

export { handle as GET, handle as POST };
