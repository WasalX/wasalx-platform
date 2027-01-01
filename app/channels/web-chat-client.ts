import { readBoundedJson } from "../../lib/bounded-json";
import { operatorResponseFailure } from "../../lib/operator-ui";
import {
  MessagingStageReceipt,
  StageMessagingConnection,
} from "../../packages/core/src/messaging-providers";
import { webChatIdentifier } from "../../packages/core/src/web-chat-session";
import type { WebChatSetupProps } from "./WebChatSetup";
import {
  activationReceipt,
  deployment,
  websitePolicy,
  type Deployment,
} from "./web-chat-contract";

export function authorizedSetup({
  workspaceKey,
  access,
  onStage,
}: WebChatSetupProps) {
  return Boolean(
    typeof workspaceKey === "string" &&
    workspaceKey.trim() &&
    access?.workspaceKey === workspaceKey &&
    access.authorized === true &&
    access.provider === "webchat" &&
    typeof access.revision === "string" &&
    access.revision.trim() &&
    typeof onStage === "function",
  );
}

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
  const stage = StageMessagingConnection.shape.name.safeParse(text("name"));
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
    return {
      success: true,
      stage: { provider: "web-chat", name: stage.data },
      policy: policy.data,
    } as const;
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
  props: WebChatSetupProps,
  key: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!authorizedSetup(props)) throw new Error("No setup access");
  if (readSetup(key) !== null) throw new Error("Check the previous setup");
  // The parent owns operation IDs and recovery. Do not advance on a stale,
  // malformed or unconfirmed receipt, including after a workspace switch.
  const staged = MessagingStageReceipt.parse(await props.onStage(setup.stage));
  signal.throwIfAborted();
  if (readSetup(key) !== null) throw new Error("Check the previous setup");
  sessionStorage.setItem(key, "pending");
  const input = {
    connectionId: staged.connectionId,
    expectedVersion: staged.version,
    ...setup.policy,
  };
  const response = await fetch(endpoint + "/activate", {
    ...options,
    method: "POST",
    headers: { ...props.mutationHeaders, "content-type": "application/json" },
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
