import { isControlPlaneBackend } from "../../../../../lib/backend";
import { ControlPlaneError } from "../../../../../lib/control-plane-data";
import { portalPublicOrigin } from "../../../../../lib/portal-session";
import {
  authenticatePortalRequest,
  authErrorResponse,
  type RequestPrincipal,
} from "../../../../../lib/request-auth";
import { normalizeUiErrorCode } from "../../../../../lib/ui-error";
import {
  deployment,
  type Deployment,
} from "../../../../channels/web-chat-contract";

const headers = { "Cache-Control": "no-store" };

export function failure(
  status: number,
  code = normalizeUiErrorCode({ status }),
) {
  return Response.json({ code }, { status, headers });
}

export async function withDeployment(
  request: Request,
  handle: (hosts: Deployment, principal: RequestPrincipal) => Promise<Response>,
) {
  try {
    const principal = await authenticatePortalRequest(
      request,
      "connection:write",
    );
    if (!isControlPlaneBackend()) return failure(503);
    if (new URL(request.url).search) return failure(400);
    const config = deployment.safeParse({
      widgetOrigin: process.env.WEB_CHAT_WIDGET_ORIGIN,
      apiOrigin: process.env.WEB_CHAT_API_ORIGIN,
      recoveryScope: JSON.stringify([principal.tenantId, principal.userId]),
    });
    if (!config.success) return failure(503);
    const portal = new URL(portalPublicOrigin());
    const hostname = (value: URL) => value.hostname.replace(/\.+$/u, "");
    if (
      portal.protocol !== "https:" ||
      hostname(new URL(config.data.widgetOrigin)) === hostname(portal) ||
      config.data.apiOrigin === portal.origin
    )
      return failure(503);
    return await handle(config.data, principal);
  } catch (error) {
    const { status } = authErrorResponse(error, { request, headers });
    if (
      status === 403 &&
      error instanceof ControlPlaneError &&
      error.code === "REAUTHENTICATION_REQUIRED"
    )
      return failure(status, error.code);
    return failure(status);
  }
}

export function success(body: unknown, status: number) {
  return Response.json(body, { status, headers });
}
