import {
  callInvitationApi,
  invitationExpired,
  invitationJson,
  invitationSignIn,
  readInvitationStart,
} from "../../../../../lib/invitation-start";

/** Creates the invitee's sign-in account, then continues as an ordinary acceptance. */
export async function POST(request: Request) {
  const start = await readInvitationStart(request, 2_048);
  if ("refusal" in start) return start.refusal;
  const { token, firstName, lastName, password } = start.body;
  const result = await callInvitationApi<{ email?: string; code?: string }>(
    "account",
    {
      token,
      firstName,
      lastName,
      password,
    },
  );
  // The account can already exist after a repeated submission or a lost reply; signing in still finishes the invitation.
  if (
    result?.status === 201 ||
    (result?.status === 409 && result.body.code === "ACCOUNT_EXISTS")
  ) {
    return invitationSignIn(request, token, result.body.email);
  }
  if (result?.status === 410) return invitationExpired();
  if (
    result?.status === 400 &&
    (result.body.code === "ACCOUNT_PASSWORD_INVALID" ||
      result.body.code === "ACCOUNT_NAME_INVALID")
  ) {
    return invitationJson({ code: result.body.code }, 422);
  }
  return invitationJson({ error: "The account could not be created" }, 503);
}
