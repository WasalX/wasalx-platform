import test from "node:test";
import { checkTenantLanes } from "./helpers/tenant-lanes.mjs";

test("ar admin, supervisor, agent and auditor shard ownership", () =>
  checkTenantLanes("ar"));
