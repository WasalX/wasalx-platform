import { companySignInResponse } from "../../../../../lib/company-sign-in-route";

export async function PUT(request: Request) {
  return companySignInResponse(request, async () => ({
    action: "require",
    body: await request.json(),
  }));
}
