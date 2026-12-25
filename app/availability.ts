import type { HoursOperations } from "../lib/hours-contract.ts";
import type { WorkspaceExecutor } from "./settings/workspace-executor";

type Availability = HoursOperations["AVAILABILITY_SHOW"]["output"];
type Save = HoursOperations["AVAILABILITY_SAVE"]["input"];

export type AvailabilityView = {
  /** null hides the switch: not read yet, or this workspace cannot answer. */
  available: boolean | null;
  saving: boolean;
  problem: "failed" | "unknown" | null;
};

export const HIDDEN_AVAILABILITY: AvailabilityView = {
  available: null,
  saving: false,
  problem: null,
};

/** The server refused it, so nothing changed. Anything else may have been saved. */
function refused(problem: unknown) {
  const { code, status } = (problem ?? {}) as {
    code?: unknown;
    status?: unknown;
  };
  return (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    !String(code ?? "").includes("UNKNOWN")
  );
}

/** Reads and changes the signed-in person's own availability. Shows a change at once and takes it back if it is not confirmed. */
export function createAvailability(
  execute: WorkspaceExecutor,
  publish: (view: AvailabilityView) => void,
  operationId: () => string = () => crypto.randomUUID(),
) {
  const abort = new AbortController();
  let view = HIDDEN_AVAILABILITY;
  /** The change whose outcome is not known. Only this same operation may be sent until it is settled. */
  let unsettled: Save | null = null;
  const show = (next: AvailabilityView) => {
    view = next;
    if (!abort.signal.aborted) publish(next);
  };
  const send = async (save: Save, confirmed: boolean) => {
    show({ available: save.available, saving: true, problem: null });
    try {
      const saved = await execute<Availability>("AVAILABILITY_SAVE", save);
      if (typeof saved?.available !== "boolean")
        throw new Error("AVAILABILITY_UNREADABLE");
      unsettled = null;
      show({ available: saved.available, saving: false, problem: null });
    } catch (problem) {
      unsettled = refused(problem) ? null : save;
      show({
        available: confirmed,
        saving: false,
        problem: unsettled ? "unknown" : "failed",
      });
    }
  };
  return {
    async load() {
      try {
        const current = await execute<Availability>(
          "AVAILABILITY_SHOW",
          {},
          abort.signal,
        );
        if (typeof current?.available === "boolean")
          show({ available: current.available, saving: false, problem: null });
      } catch {
        show(HIDDEN_AVAILABILITY);
      }
    },
    async toggle() {
      if (view.available === null || view.saving || unsettled) return;
      await send(
        { operation_id: operationId(), available: !view.available },
        view.available,
      );
    },
    async checkAgain() {
      if (view.available === null || view.saving || !unsettled) return;
      await send(unsettled, view.available);
    },
    stop: () => abort.abort(),
  };
}
