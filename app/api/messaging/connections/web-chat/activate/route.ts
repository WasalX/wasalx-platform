import { readOptionalJsonObject } from "../../../../../../lib/bounded-json";
import { requestWebChatActivation } from "../../../../../../lib/control-plane-data";
import {
  activation,
  activationReceipt,
} from "../../../../../channels/web-chat-contract";
import { failure, success, withDeployment } from "../setup";

export async function POST(request: Request) {
  return withDeployment(request, async (hosts, principal) => {
    const input = activation(hosts).safeParse(
      await readOptionalJsonObject(request),
    );
    if (!input.success) return failure(400);
    const receipt = activationReceipt(input.data).safeParse(
      await requestWebChatActivation(principal, input.data),
    );
    return receipt.success ? success(receipt.data, 201) : failure(502);
  });
}
