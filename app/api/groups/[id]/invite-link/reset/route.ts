import { groupInviteRoute } from "../../../_invite-link";

export const POST = (
  request: Request,
  context: { params: Promise<{ id: string }> },
) => groupInviteRoute(request, context, "reset");
