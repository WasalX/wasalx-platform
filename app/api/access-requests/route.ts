import { readBoundedJson } from "../../../lib/bounded-json.ts";
import { parseAccessRequest } from "../../../packages/core/src/access-request.ts";

export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};
const reply = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers });

export async function POST(request: Request) {
  let body: unknown;
  // Requiring JSON makes a cross-site form post impossible.
  try {
    body = await readBoundedJson(
      new Response(request.body, { headers: request.headers }),
      16_384,
    );
  } catch {
    return reply(400, { code: "ACCESS_REQUEST_INVALID", fields: [] });
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    return reply(400, { code: "ACCESS_REQUEST_INVALID", fields: [] });
  const { website, ...input } = body as Record<string, unknown>;
  // People never see this field. A filled one is a bot, which gets the usual answer and is not stored.
  if (website) return reply(202, { accepted: true });
  const parsed = parseAccessRequest(input);
  if (!parsed.ok)
    return reply(400, {
      code: "ACCESS_REQUEST_INVALID",
      fields: parsed.invalid,
    });
  const base = process.env.CONTROL_API_URL;
  if (!base) return reply(503, { code: "ACCESS_REQUEST_UNAVAILABLE" });
  try {
    const response = await fetch(new URL("/public/v1/access-requests", base), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(parsed.request),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await response.body?.cancel();
    if (response.status === 202) return reply(202, { accepted: true });
    if (response.status === 429)
      return reply(429, { code: "ACCESS_REQUEST_LIMIT" });
  } catch {
    /* An unreachable service is reported below, so the form keeps what the visitor wrote. */
  }
  return reply(503, { code: "ACCESS_REQUEST_UNAVAILABLE" });
}
