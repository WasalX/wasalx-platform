/** Drafts saved before drafts had an owner; nobody can tell whose they are. */
const UNOWNED_PREFIXES = [
  "wasalx:workflow-draft:",
  "wasalx:ticket-event-draft:",
];

/** `scope` is the workspace and the signed-in person, so a shared browser never offers one person's draft to another. */
export const automationDraftKey = (
  kind: "flow" | "ticket-event",
  scope: string,
  source: string,
) => `wasalx:automation-draft:${kind}:${scope}:${source}`;

/** `storage` is a function because reading `window.localStorage` itself can throw. */
export function forgetUnownedAutomationDrafts(storage: () => Storage) {
  try {
    const store = storage();
    const keys = Array.from({ length: store.length }, (_, index) =>
      store.key(index),
    );
    for (const key of keys)
      if (key && UNOWNED_PREFIXES.some((prefix) => key.startsWith(prefix)))
        store.removeItem(key);
  } catch {
    /* Browser storage can be unavailable. */
  }
}
