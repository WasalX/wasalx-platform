import { ownAccountResponse } from "../../../../lib/own-account-route";

export async function GET(request: Request) {
  return ownAccountResponse(request, () => {
    const cursor = new URL(request.url).searchParams.get("cursor") ?? undefined;
    return { action: "history", ...(cursor ? { cursor } : {}) };
  });
}
