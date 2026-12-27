import assert from "node:assert/strict";
import test from "node:test";
import {
  automationDraftKey,
  forgetUnownedAutomationDrafts,
} from "../lib/automation-drafts.ts";

function memoryStorage(entries: Record<string, string>) {
  const values = new Map(Object.entries(entries));
  return {
    values,
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => void values.delete(key),
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test("a draft belongs to one person, one workspace and one editor", () => {
  const keys = [
    automationDraftKey("flow", "workspace-a:maya", "new"),
    automationDraftKey("flow", "workspace-a:omar", "new"),
    automationDraftKey("flow", "workspace-b:maya", "new"),
    automationDraftKey("ticket-event", "workspace-a:maya", "new"),
  ];
  assert.equal(new Set(keys).size, keys.length);
});

test("only drafts without an owner are removed", () => {
  const own = automationDraftKey("flow", "workspace-a:maya", "new");
  const colleague = automationDraftKey(
    "ticket-event",
    "workspace-a:omar",
    "new:ticket_closed",
  );
  const store = memoryStorage({
    "wasalx:workflow-draft:workspace-a:new": "{}",
    [own]: "{}",
    "wasalx:workflow-draft:workspace-b:version-1": "{}",
    "wasalx:ticket-event-draft:workspace-a:new:ticket_closed": "{}",
    [colleague]: "{}",
    "wasalx.theme": "dark",
  });
  forgetUnownedAutomationDrafts(() => store);
  assert.deepEqual([...store.values.keys()], [own, colleague, "wasalx.theme"]);
});

test("blocked browser storage does not stop the portal", () => {
  assert.doesNotThrow(() =>
    forgetUnownedAutomationDrafts(() => {
      throw new Error("SecurityError");
    }),
  );
});
