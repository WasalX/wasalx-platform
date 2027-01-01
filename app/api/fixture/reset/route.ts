import { portalDataBackend } from "../../../../lib/backend.ts";

const headers = { "cache-control": "private, no-store" };

export async function POST(request?: Request) {
  if (portalDataBackend() !== "fixture") {
    return Response.json({ error: "Not found" }, { status: 404, headers });
  }
  const body = request
    ? ((await request.json().catch(() => null)) as {
        extraGroups?: unknown;
        statusPhase?: unknown;
      } | null)
    : null;
  const { resetFixtureData, seedExtraFixtureGroups } =
    await import("../../../../lib/fixture-data.ts");
  const { resetFixtureDeveloper } =
    await import("../../../../lib/fixture-developer.ts");
  const { resetFixtureStatus } =
    await import("../../../../lib/fixture-status.ts");
  resetFixtureStatus(body?.statusPhase);
  resetFixtureData();
  resetFixtureDeveloper();
  if (
    body &&
    typeof body.extraGroups === "number" &&
    Number.isSafeInteger(body.extraGroups) &&
    body.extraGroups > 0 &&
    body.extraGroups <= 150
  ) {
    seedExtraFixtureGroups(body.extraGroups);
  }
  return Response.json({ reset: true }, { status: 200, headers });
}
