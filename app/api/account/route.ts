import { ownAccountResponse } from "../../../lib/own-account-route";

export async function GET(request: Request) {
  return ownAccountResponse(request, () => ({ action: "read" }));
}
