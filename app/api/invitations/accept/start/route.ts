import {
  callInvitationApi,
  invitationExpired,
  invitationJson,
  invitationSignIn,
  readInvitationStart,
} from "../../../../../lib/invitation-start";

type InvitationPreview = {
  email: string;
  display_name: string | null;
  workspace_name: string;
  next: "create_account" | "sign_in";
  /** The company sign-in that serves the invited address. */
  provider?: string;
};

export async function POST(request: Request) {
  const start = await readInvitationStart(request);
  if ("refusal" in start) return start.refusal;
  const preview = await callInvitationApi<InvitationPreview>("preview", {
    token: start.body.token,
  });
  if (preview?.status === 410) return invitationExpired();
  if (preview?.status !== 200) {
    return invitationJson({ error: "The invitation could not be opened" }, 503);
  }
  const { email, display_name, workspace_name, next, provider } = preview.body;
  if (next === "create_account") {
    return invitationJson({
      account: { email, name: display_name, workspace: workspace_name },
    });
  }
  return invitationSignIn(request, start.body.token, email, provider);
}
