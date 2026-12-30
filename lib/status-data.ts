import type { StatusNotice } from "../packages/core/src/platform-status.ts";
import { currentPortalSession } from "./control-plane-data";

export async function getStatusNotices(cursor?: string | null) {
  return callStatus<{ items: StatusNotice[]; nextCursor: string | null }>(
    `/v1/status/notices${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
  );
}

export async function acknowledgeStatusNotice(id: string) {
  return callStatus<{ id: string; acknowledgedAt: string }>(
    "/v1/status/notices/acknowledge",
    { method: "POST", body: JSON.stringify({ id }) },
  );
}

async function callStatus<T>(path: string, init?: RequestInit) {
  const session = await currentPortalSession();
  const base = process.env.CONTROL_API_URL?.replace(/\/$/u, "");
  if (!base) throw new Error("CONTROL_API_URL is required");
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${session.accessToken}`);
  headers.set("x-wasalx-tenant-id", session.tenantId);
  headers.set("accept", "application/json");
  if (init?.body !== undefined) headers.set("content-type", "application/json");
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw Object.assign(new Error("Status request failed"), {
      status: response.status,
    });
  }
  return (await response.json()) as T;
}
