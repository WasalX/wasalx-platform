import { companySignInResponse } from "../../../../lib/company-sign-in-route";

export async function GET(request: Request) {
  return companySignInResponse(request, () => ({ action: "read" }));
}

export async function PUT(request: Request) {
  return companySignInResponse(request, async () => ({
    action: "save",
    body: await request.json(),
  }));
}

export async function DELETE(request: Request) {
  return companySignInResponse(request, () => ({ action: "remove" }));
}
