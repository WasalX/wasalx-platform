import { groupInviteRoute } from "../../../_invite-link";

export const GET = (
  request: Request,
  context: { params: Promise<{ id: string }> },
) => groupInviteRoute(request, context, "capability");
