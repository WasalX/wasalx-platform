import type { MetaSocialSetupAvailability } from "@wasalx/core/meta-social-setup";
import type { ChannelSetup } from "../../lib/channels-catalog";
import { normalizeUiErrorCode } from "../../lib/ui-error";
import { metaSocialModes } from "../../packages/core/src/meta-social-setup";
import { stageMessagingConnection } from "./messaging-stage-client";
import { availableModes, type MetaSocialSetupInput } from "./meta-social-form";

type Context = Parameters<ChannelSetup["render"]>[0];
type Receipt = Awaited<ReturnType<typeof stageMessagingConnection>>;
export type StartMetaSocialOAuth = (
  request: Readonly<{
    connectionId: Receipt["connectionId"];
    expectedVersion: Receipt["version"];
    selection: Readonly<MetaSocialSetupInput["selection"]>;
  }>,
) => Promise<void>;

export type MetaSocialSnapshot =
  | { phase: "idle" | "accepted" | "uncertain"; input?: never }
  | { phase: "busy" | "resume" | "retry"; input: MetaSocialSetupInput };

// One in-memory attempt per authorized renderer. Catalog collapse unmounts the
// editor, but must never turn a pending or committed POST into another POST.
export function createMetaSocialAttempt(
  authority: ChannelSetup["authority"],
  availability: MetaSocialSetupAvailability,
  mutationHeaders: Parameters<typeof stageMessagingConnection>[1],
  startOAuth: StartMetaSocialOAuth,
) {
  if (!authority || typeof startOAuth !== "function") return null;
  const { workspaceKey, revision } = authority;
  const provider = Object.values(metaSocialModes).find(
    (mode) => mode.provider === authority.provider,
  )?.provider;
  if (
    !provider ||
    typeof workspaceKey !== "string" ||
    !workspaceKey.trim() ||
    typeof revision !== "string" ||
    !revision.trim() ||
    authority.authorized !== true
  )
    return null;
  const modes = availableModes(provider, availability);
  if (!modes.length) return null;

  const current = () => {
    const live = availableModes(provider, availability);
    return (
      authority?.authorized === true &&
      authority.workspaceKey === workspaceKey &&
      authority.revision === revision &&
      authority.provider === provider &&
      modes.length === live.length &&
      modes.every((mode, i) => mode === live[i])
    );
  };

  function matches(context: Context) {
    return (
      current() &&
      context.workspaceKey === workspaceKey &&
      context.revision === revision &&
      context.provider === provider &&
      typeof context.onChanged === "function"
    );
  }

  let snapshot: MetaSocialSnapshot = { phase: "idle" };
  let receipt: Receipt | undefined;
  let editor: Context | undefined;
  let changed = false;
  const listeners = new Set<() => void>();

  function publish(next: MetaSocialSnapshot) {
    snapshot = next;
    for (const notify of listeners) notify();
  }

  function refresh() {
    if (!changed || snapshot.phase === "busy" || !editor || !matches(editor))
      return;
    changed = false;
    editor.onChanged();
  }

  async function submit(context: Context, input: MetaSocialSetupInput) {
    if (editor !== context || !matches(context)) return;
    if (snapshot.phase === "idle") {
      if (
        !modes.some(
          (mode) =>
            mode.authMode === input.selection.authMode &&
            mode.provider === input.selection.provider,
        )
      )
        return;
      input = {
        name: input.name,
        selection: Object.freeze({ ...input.selection }),
      };
      publish({ phase: "busy", input });
      try {
        receipt = await stageMessagingConnection(
          { name: input.name, provider: input.selection.provider },
          mutationHeaders,
        );
      } catch (error) {
        // A network failure, 5xx or malformed receipt can hide a committed write.
        const code = normalizeUiErrorCode(error);
        if (
          code === "VALIDATION_ERROR" ||
          code === "PLAN_LIMIT_REACHED" ||
          code === "RATE_LIMITED"
        ) {
          publish({ phase: "idle" });
          throw new Error("Stage rejected");
        }
        publish({ phase: "uncertain" });
        return;
      }
      changed = true;
      if (editor !== context || !matches(context)) {
        publish({ phase: "resume", input });
        refresh();
        return;
      }
    } else if (snapshot.phase === "resume" || snapshot.phase === "retry") {
      // An explicit continuation always uses the original selection and receipt.
      input = snapshot.input;
      publish({ phase: "busy", input });
    } else return;

    if (!receipt) return;
    try {
      await startOAuth({
        connectionId: receipt.connectionId,
        expectedVersion: receipt.version,
        selection: input.selection,
      });
    } catch {
      publish({ phase: "retry", input });
      refresh();
      return;
    }
    receipt = undefined;
    publish({ phase: "accepted" });
    refresh();
  }

  return {
    modes,
    matches,
    getSnapshot: () => snapshot,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    mount(context: Context) {
      editor = context;
      refresh();
      return () => {
        if (editor === context) editor = undefined;
      };
    },
    submit,
  };
}
