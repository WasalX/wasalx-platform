import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sourceUrl = new URL(
  "../services/control-api/src/group-workspace.controller.ts",
  import.meta.url,
);

test("group message delivery pages filter invisible rows before applying the page limit", async () => {
  const source = await readFile(sourceUrl, "utf8");
  const routedStart = source.indexOf("routed_deliveries AS (");
  const routedEnd = source.indexOf("    ), items AS (", routedStart);
  assert(
    routedStart >= 0 && routedEnd > routedStart,
    "routed delivery query is present",
  );
  const routed = source.slice(routedStart, routedEnd);
  assert.equal(
    (routed.match(/content_type<>'\$\{GROUP_REACTION_CONTENT_TYPE\}'/g) ?? [])
      .length,
    2,
  );
  assert.equal(
    (routed.match(/btrim\(delivery\.message_body\)/g) ?? []).length,
    2,
  );
  assert.equal(
    (
      routed.match(
        /deliveryNotEchoedSql\("route_group\.enabled_at","route_group"\)/g,
      ) ?? []
    ).length,
    2,
  );
});
