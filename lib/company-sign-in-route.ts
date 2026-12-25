import type { CompanySignInChange } from "./company-sign-in.ts";
import { companySignIn } from "./data.ts";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "./request-auth.ts";

/** Runs one company sign-in request for the signed-in workspace. */
export async function companySignInResponse(
  request: Request,
  change: () => CompanySignInChange | Promise<CompanySignInChange>,
) {
  try {
    await authenticatePortalRequest(
      request,
      request.method === "GET" ? "settings:read" : "settings:write",
    );
    return Response.json(await companySignIn(await change()), {
      headers: { "cache-control": "private, no-store" },
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
