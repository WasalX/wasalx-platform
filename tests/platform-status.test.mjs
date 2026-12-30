import assert from "node:assert/strict";
import test from "node:test";
import {
  isStatusNoticeActive,
  parsePublicStatus,
} from "../packages/core/src/platform-status.ts";

test("status notice scheduling clears at the earliest end or auto-clear instant", () => {
  const notice = {
    startsAt: "2026-01-01T00:00:00Z",
    endsAt: "2026-01-03T00:00:00Z",
    autoClearAt: "2026-01-02T00:00:00Z",
  };
  assert.equal(
    isStatusNoticeActive(notice, new Date("2026-01-01T23:59:59Z")),
    true,
  );
  assert.equal(
    isStatusNoticeActive(notice, new Date("2026-01-02T00:00:00Z")),
    false,
  );
});

test("public status validation rejects a scalar response", () => {
  assert.throws(() => parsePublicStatus(null), /invalid/i);
  const value = parsePublicStatus({
    components: [],
    incidents: [],
    maintenance: [],
    notices: [],
  });
  assert.deepEqual(value.notices, []);
});
