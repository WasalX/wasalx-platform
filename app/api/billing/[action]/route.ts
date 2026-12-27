import {
  changeBilling,
  exportBillingInvoices,
  getBillingInvoicePdf,
  getBillingInvoices,
  getBillingOverview,
} from "../../../../lib/data";
import { listPageResponse, listQuery } from "../../../../lib/list-page.ts";
import {
  authenticatePortalRequest,
  authErrorResponse,
} from "../../../../lib/request-auth";

const HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
};
type Context = { params: Promise<{ action: string }> };
const notFound = () =>
  Response.json({ error: "Not found" }, { status: 404, headers: HEADERS });

export async function GET(request: Request, context: Context) {
  try {
    const { action } = await context.params;
    if (action === "export") {
      await authenticatePortalRequest(request, "billing:export");
      return new Response(await exportBillingInvoices(), {
        headers: {
          ...HEADERS,
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": 'attachment; filename="wasalx-invoices.csv"',
        },
      });
    }
    if (action === "pdf") {
      await authenticatePortalRequest(request, "billing:export");
      const query = new URL(request.url).searchParams;
      return new Response(
        await getBillingInvoicePdf(
          query.get("invoice") ?? "",
          query.get("document") ?? "invoice",
        ),
        {
          headers: {
            ...HEADERS,
            "content-type": "application/pdf",
            "content-disposition": "attachment",
          },
        },
      );
    }
    await authenticatePortalRequest(request, "billing:read");
    if (action === "overview")
      return Response.json(await getBillingOverview(), { headers: HEADERS });
    if (action === "invoices")
      return listPageResponse(
        await getBillingInvoices(listQuery(new URL(request.url).searchParams)),
      );
    return notFound();
  } catch (error) {
    return authErrorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const { action } = await context.params;
    await authenticatePortalRequest(request, "billing:write");
    if (action !== "plan" && action !== "cancellation" && action !== "profile")
      return notFound();
    return Response.json(await changeBilling(action, await request.json()), {
      headers: HEADERS,
    });
  } catch (error) {
    return authErrorResponse(error);
  }
}
