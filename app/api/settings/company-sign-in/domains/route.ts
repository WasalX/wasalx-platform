import { companySignInResponse } from "../../../../../lib/company-sign-in-route";

export async function POST(request: Request) {
  return companySignInResponse(request, async () => ({
    action: "addDomain",
    body: await request.json(),
  }));
}
