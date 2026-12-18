import test from "node:test";
import { checkTenantLanes } from "./helpers/tenant-lanes.mjs";

test("en admin, supervisor, agent and auditor shard ownership", () =>
  checkTenantLanes("en"));
