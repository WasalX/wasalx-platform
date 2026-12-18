import { ownAccountResponse } from "../../../../../lib/own-account-route";

type Context = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, context: Context) {
  return ownAccountResponse(request, async () => ({
    action: "removeAuthenticator",
    authenticator: (await context.params).id,
  }));
}
