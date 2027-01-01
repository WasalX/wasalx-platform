import { readBoundedJson } from "../../lib/bounded-json";
import { operatorResponseFailure } from "../../lib/operator-ui";
import { normalizeUiErrorCode } from "../../lib/ui-error";
import { StageMessagingConnection } from "../../packages/core/src/messaging-providers";
import { webChatIdentifier } from "../../packages/core/src/web-chat-session";
import { stageMessagingConnection } from "./messaging-stage-client";
import {
  activationReceipt,
  deployment,
  websitePolicy,
  type Deployment,
} from "./web-chat-contract";

const rejected = new Set([
  "UNAUTHENTICATED",
  "REAUTHENTICATION_REQUIRED",
  "FORBIDDEN",
  "VALIDATION_ERROR",
  "PLAN_LIMIT_REACHED",
]);
const endpoint = "/api/messaging/connections/web-chat";
const options = { redirect: "error", cache: "no-store" } as const;

export async function loadDeployment(signal: AbortSignal) {
  const response = await fetch(endpoint, {
    ...options,
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) throw await operatorResponseFailure(response, "");
  return deployment.parse(await readBoundedJson(response));
}

export function parseSetup(form: FormData, hosts: Deployment) {
  const text = (key: string) => String(form.get(key) ?? "").trim();
  const stage = StageMessagingConnection.safeParse({
    provider: "web-chat",
    name: text("name"),
  });
  const welcome = text("welcome");
  const sites = text("origins")
    .split(/\r?\n/u)
    .map((line) => line.trim());
  const policy = websitePolicy(hosts).safeParse({
    publicBrand: { name: text("brand"), ...(welcome ? { welcome } : {}) },
    allowAnonymous: form.get("anonymous") === "on",
    allowedOrigins: [...new Set(sites.filter(Boolean))],
  });
  if (stage.success && policy.success)
    return { success: true, stage: stage.data, policy: policy.data } as const;
  const fields = new Set<string>();
  if (!stage.success) fields.add("name");
  for (const { path } of policy.error?.issues ?? []) {
    if (path[0] === "publicBrand")
      fields.add(path[1] === "welcome" ? "welcome" : "brand");
    else fields.add(path[0] === "allowAnonymous" ? "anonymous" : "origins");
  }
  return { success: false, fields } as const;
}

export function readSetup(key: string) {
  const record = sessionStorage.getItem(key);
  if (record === null) return null;
  if (record === "pending") return "pending";
  return { widgetId: webChatIdentifier.parse(JSON.parse(record)) };
}

export async function enableChat(
  setup: Extract<ReturnType<typeof parseSetup>, { success: true }>,
  headers: Record<string, string>,
  key: string,
) {
  // Persist the fence before the first allocating POST. A lost response,
  // reload or unmount must never send the operator back to a fresh form.
  if (readSetup(key) !== null) throw new Error("Check the previous setup");
  sessionStorage.setItem(key, "pending");
  const staged = await stageMessagingConnection(setup.stage, headers).catch(
    (error) => {
      if (rejected.has(normalizeUiErrorCode(error)))
        sessionStorage.removeItem(key);
      throw error;
    },
  );
  const input = {
    connectionId: staged.connectionId,
    expectedVersion: staged.version,
    ...setup.policy,
  };
  const response = await fetch(endpoint + "/activate", {
    ...options,
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await operatorResponseFailure(response, "");
  if (response.status !== 201) throw new Error("Invalid activation status");
  const { widgetId } = activationReceipt(input).parse(
    await readBoundedJson(response),
  );
  sessionStorage.setItem(key, JSON.stringify(widgetId));
  return widgetId;
}
