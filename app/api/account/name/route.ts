import { ownAccountResponse } from "../../../../lib/own-account-route";

export async function PUT(request: Request) {
  return ownAccountResponse(request, async () => ({
    action: "rename",
    name: ((await request.json()) as { name?: unknown } | null)?.name,
  }));
}
