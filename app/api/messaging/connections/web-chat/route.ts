import { reply, withDeployment } from "./setup";

export async function GET(request: Request) {
  return withDeployment(request, async (hosts) => reply(hosts, 200));
}
