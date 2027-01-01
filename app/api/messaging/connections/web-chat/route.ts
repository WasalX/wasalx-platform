import { success, withDeployment } from "./setup";

export async function GET(request: Request) {
  return withDeployment(request, async (hosts) => success(hosts, 200));
}
