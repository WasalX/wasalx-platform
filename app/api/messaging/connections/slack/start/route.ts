import { readBoundedJsonText } from "../../../../../../lib/bounded-json";
import {
  ControlPlaneError,
  requestSlackOAuth,
} from "../../../../../../lib/control-plane-data";
import { PortalSessionError } from "../../../../../../lib/portal-session";
import {
  AuthorizationError,
  RequestSecurityError,
} from "../../../../../../lib/request-auth";
import {
  authorizeSlack,
  parseSlackTarget,
  slackHeaders,
  slackNavigation,
} from "../../../../../../lib/slack-oauth.server.ts";
import { normalizeUiErrorCode } from "../../../../../../lib/ui-error";

function failure(status: number, code = normalizeUiErrorCode({ status })) {
  return Response.json({ code }, { status, headers: slackHeaders });
}

export async function POST(request: Request) {
  try {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.search) return failure(400);
    const { session, loginDigest, callbackUri } = await authorizeSlack(
      request,
      url,
    );
    const target = await readBoundedJsonText(request, 1024)
      .then(parseSlackTarget)
      .catch(() => null);
    if (!target) return failure(400);
    const createdAt = Date.now();
    const result = await requestSlackOAuth(session, target);
    return await slackNavigation(request, result, callbackUri, {
      loginDigest,
      createdAt,
      target,
    });
  } catch (error) {
    if (
      error instanceof PortalSessionError ||
      error instanceof AuthorizationError ||
      error instanceof RequestSecurityError
    )
      return failure(error.status);
    if (error instanceof ControlPlaneError) {
      if (error.status === 403 && error.code === "REAUTHENTICATION_REQUIRED")
        return failure(403, error.code);
      if ([400, 401, 403, 409, 429, 503].includes(error.status))
        return failure(error.status);
    }
    return failure(502);
  }
}
