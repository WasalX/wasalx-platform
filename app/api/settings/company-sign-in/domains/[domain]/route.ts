import { companySignInResponse } from "../../../../../../lib/company-sign-in-route";

type Context = { params: Promise<{ domain: string }> };

/** Looks for the domain's DNS record. */
export async function POST(request: Request, context: Context) {
  return companySignInResponse(request, async () => ({
    action: "checkDomain",
    domain: (await context.params).domain,
  }));
}

export async function DELETE(request: Request, context: Context) {
  return companySignInResponse(request, async () => ({
    action: "removeDomain",
    domain: (await context.params).domain,
  }));
}
