import { isControlPlaneBackend } from "../../../../../lib/backend";
import { readOptionalJsonObject } from "../../../../../lib/bounded-json";
import {
  ControlPlaneError,
  requestMessagingStage,
} from "../../../../../lib/control-plane-data";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../../lib/request-auth";
import { normalizeUiErrorCode } from "../../../../../lib/ui-error";
import {
  MessagingStageReceipt,
  messagingStageRequests,
  type MessagingStageAction,
} from "../../../../../packages/core/src/messaging-providers";

const headers = { "Cache-Control": "no-store" };

function failure(status: number, code = normalizeUiErrorCode({ status })) {
  return Response.json({ code }, { status, headers });
}

export async function handleStage(
  request: Request,
  action: MessagingStageAction,
) {
  const { schema, status } = messagingStageRequests[action];
  try {
    const principal = await authenticatePortalRequest(
      request,
      "connection:write",
    );
    if (!isControlPlaneBackend()) return failure(503);
    if (new URL(request.url).search) return failure(400);
    const input = schema.safeParse(await readOptionalJsonObject(request));
    if (!input.success) return failure(400);
    const receipt = MessagingStageReceipt.safeParse(
      await requestMessagingStage(principal, input.data, action),
    );
    if (!receipt.success) return failure(502);
    return Response.json(receipt.data, { status, headers });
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
