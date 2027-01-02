import { handleStage } from "../handle-stage";

export function POST(request: Request) {
  return handleStage(request, "recover");
}
