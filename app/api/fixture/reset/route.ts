import { portalDataBackend } from "../../../../lib/backend.ts";

const headers = { "cache-control": "private, no-store" };

export async function POST(request?: Request) {
  if (portalDataBackend() !== "fixture") {
    return Response.json({ error: "Not found" }, { status: 404, headers });
  }
  const scenario = request
    ? new URL(request.url).searchParams.get("scenario")
    : null;
  if (scenario !== null && scenario !== "group-bulk") {
    return Response.json(
      { error: "Unknown fixture scenario" },
      { status: 400, headers },
    );
  }
  const { resetFixtureData } = await import("../../../../lib/fixture-data.ts");
  resetFixtureData(scenario ?? undefined);
  return Response.json({ reset: true }, { status: 200, headers });
}
