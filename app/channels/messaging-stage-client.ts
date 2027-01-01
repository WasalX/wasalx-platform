import { readBoundedJson } from "../../lib/bounded-json";
import { operatorResponseFailure } from "../../lib/operator-ui";
import {
  type MessagingStageInput,
  MessagingStageReceipt,
  StageMessagingConnection,
} from "../../packages/core/src/messaging-providers";

export async function stageMessagingConnection(
  input: MessagingStageInput,
  mutationHeaders: Record<string, string>,
) {
  const body = StageMessagingConnection.safeParse(input);
  if (!body.success)
    throw Object.assign(new Error("Invalid messaging setup"), { status: 400 });

  // A successful POST allocates a new connection, so never retry an unknown outcome.
  const response = await fetch("/api/messaging/connections/stage", {
    method: "POST",
    headers: { ...mutationHeaders, "content-type": "application/json" },
    body: JSON.stringify(body.data),
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw await operatorResponseFailure(response, "");
  const receipt = MessagingStageReceipt.safeParse(
    await readBoundedJson(response),
  );
  if (response.status !== 201 || !receipt.success)
    throw Object.assign(new Error("Invalid messaging receipt"), {
      status: 502,
    });
  return receipt.data;
}
