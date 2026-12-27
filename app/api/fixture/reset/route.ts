import { portalDataBackend } from "../../../../lib/backend.ts";

const headers = { "cache-control": "private, no-store" };

export async function POST() {
  if (portalDataBackend() !== "fixture") {
    return Response.json({ error: "Not found" }, { status: 404, headers });
  }
  const { resetFixtureData } = await import("../../../../lib/fixture-data.ts");
  const { resetFixtureDeveloper } = await import("../../../../lib/fixture-developer.ts");
  resetFixtureData();
  resetFixtureDeveloper();
  return Response.json({ reset: true }, { status: 200, headers });
}
