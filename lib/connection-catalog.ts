import { z } from "zod";
import { ConnectionCatalogSchema } from "../packages/core/src/messaging-contract.ts";
import { readBoundedJson } from "./bounded-json.ts";

export type { ConnectionCatalogTotal } from "../packages/core/src/messaging-contract.ts";

const responseSchema = z.strictObject({ data: ConnectionCatalogSchema });

/** A failed read is distinct from a workspace with no configured providers. */
export async function getConnectionCatalog(signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(15_000);
  const response = await fetch("/api/connections/catalog", {
    cache: "no-store",
    redirect: "error",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (!response.ok) throw new Error("Connection catalog unavailable");
  const result = responseSchema.safeParse(await readBoundedJson(response));
  if (!result.success) throw new Error("Invalid connection catalog");
  return result.data.data;
}
