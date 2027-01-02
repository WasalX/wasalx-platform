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

export function parseSetup(
  form: FormData,
  hosts: Deployment,
  resume?: ReturnType<typeof MessagingStageReceipt.parse>,
) {
  const text = (key: string) => String(form.get(key) ?? "").trim();
  const name = text("name");
  const valid =
    !!resume || StageMessagingConnection.shape.name.safeParse(name).success;
  const welcome = text("welcome");
  const sites = text("origins")
    .split(/\r?\n/u)
    .map((line) => line.trim());
  const policy = websitePolicy(hosts).safeParse({
    publicBrand: { name: text("brand"), ...(welcome ? { welcome } : {}) },
    allowAnonymous: form.get("anonymous") === "on",
    allowedOrigins: [...new Set(sites.filter(Boolean))],
  });
  if (valid && policy.success)
    return {
      success: true,
      stage: resume ?? { provider: "web-chat" as const, name },
      policy: policy.data,
    } as const;
  const fields = new Set<string>();
  if (!valid) fields.add("name");
  for (const { path } of policy.error?.issues ?? []) {
    if (path[0] === "publicBrand")
      fields.add(path[1] === "welcome" ? "welcome" : "brand");
    else fields.add(path[0] === "allowAnonymous" ? "anonymous" : "origins");
  }
  return { success: false, fields } as const;
}

export function readSetup(key: string) {
  const record = sessionStorage.getItem(key);
  if (record === null || record === "pending") return record;
  const saved = JSON.parse(record);
  return typeof saved === "string"
    ? { widgetId: webChatIdentifier.parse(saved) }
    : MessagingStageReceipt.parse(saved);
}

export async function enableChat(
  setup: Extract<ReturnType<typeof parseSetup>, { success: true }>,
  props: WebChatSetupProps,
  key: string,
  signal: AbortSignal,
) {
  if (!authorizedSetup(props)) throw new Error("No setup access");
  const { stage } = setup;
  const prior = "connectionId" in stage ? JSON.stringify(stage) : null;
  function guard() {
    signal.throwIfAborted();
    if (sessionStorage.getItem(key) !== prior) throw new Error("Setup changed");
  }
  guard();
  const staged =
    "connectionId" in stage
      ? stage
      : MessagingStageReceipt.parse(await props.onStage(stage));
  guard();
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
  if (!response.ok) {
    const failure = await operatorResponseFailure(response, "");
    // Only a definitive MFA refusal proves activation did not run.
    if (response.status === 403 && failure.code === "REAUTHENTICATION_REQUIRED")
      sessionStorage.setItem(key, JSON.stringify(staged));
    throw failure;
  }
  if (response.status !== 201) throw new Error("Invalid activation status");
  const { widgetId } = activationReceipt(input).parse(
    await readBoundedJson(response),
  );
  sessionStorage.setItem(key, JSON.stringify(widgetId));
  return widgetId;
}
