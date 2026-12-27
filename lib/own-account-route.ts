import { ownAccount } from "./data.ts";
import type { OwnAccountChange } from "./own-account.ts";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "./request-auth.ts";

/** Runs one request about the signed-in person's own account. */
export async function ownAccountResponse(
  request: Request,
  change: () => OwnAccountChange | Promise<OwnAccountChange>,
) {
  try {
    await authenticatePortalRequest(request, "account:own");
    return Response.json(await ownAccount(await change()), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
