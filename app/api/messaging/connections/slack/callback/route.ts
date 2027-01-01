import {
  slackHeaders,
  slackReturn,
} from "../../../../../../lib/slack-oauth.server.ts";

export async function GET(request: Request) {
  const response = new Response(null, {
    status: 303,
    headers: { ...slackHeaders, Location: "/app?view=connections" },
  });
  try {
    await slackReturn(request, response);
  } catch {
    // Re-read authoritative setup on return. Never expose a query or diagnostic.
  }
  return response;
}
