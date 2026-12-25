import type {
  ApprovedTemplate,
  TemplateReceiptAction,
  TemplateRefusal,
  TemplateSendResult,
} from "../../lib/start-conversation-contract";
import type { WorkspaceExecutor } from "../settings/workspace-executor";

export type TemplateOutcome =
  | { state: "SENT" }
  | { state: "EXISTING"; number: string }
  | { state: "NOT_SENT"; reason: TemplateRefusal }
  /** The operation id stays stored; only a receipt can end this. */
  | { state: "UNKNOWN" }
  /** Nothing was dispatched because the id could not be stored. */
  | { state: "STORAGE" }
  /** Another request of this conversation is still running. */
  | { state: "BUSY" };

type RecoveryStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export const templateRecoveryKey = (recoveryScope: string, ticketId: string) =>
  `wasalx:ticket-template:${recoveryScope}:${ticketId}`;

/** Probably refused before anything was stored, but only a receipt proves it. */
const rejected = new Map<unknown, TemplateRefusal>([
  [400, "REFUSED"],
  [404, "UNAVAILABLE"],
  [413, "REFUSED"],
  [422, "REFUSED"],
]);

/**
 * Sends one template at a time. The operation id is stored before the request leaves
 * and stays there until the server names a final result, so nothing is sent twice:
 * not after a lost answer, a reload or a second click.
 */
export function createTemplateSender({
  newId = () => crypto.randomUUID(),
  recoveryScope,
  storage,
  ticketId,
}: {
  newId?: () => string;
  recoveryScope: string;
  /** Reading `window.sessionStorage` itself can throw. */
  storage: () => RecoveryStorage;
  ticketId: string;
}) {
  const key = templateRecoveryKey(recoveryScope, ticketId);
  let running = false;

  /** Throws when the storage or its record cannot be read: then nothing may be sent. */
  const pending = () => {
    const value = storage().getItem(key);
    if (value !== null && !UUID.test(value))
      throw new Error("The stored operation is not readable");
    return value;
  };

  const settle = (result: TemplateSendResult): TemplateOutcome => {
    if (result.state === "UNKNOWN") return { state: "UNKNOWN" };
    if (
      result.state !== "APPLIED" &&
      result.state !== "EXISTING" &&
      !(result.state === "NOT_APPLIED" && result.terminal === true)
    )
      return { state: "UNKNOWN" };
    storage().removeItem(key);
    if (result.state === "APPLIED") return { state: "SENT" };
    if (result.state === "EXISTING")
      return { state: "EXISTING", number: result.ticket_number };
    return { state: "NOT_SENT", reason: result.reason };
  };

  const once = async (
    work: () => Promise<TemplateOutcome>,
  ): Promise<TemplateOutcome> => {
    if (running) return { state: "BUSY" };
    running = true;
    try {
      return await work();
    } finally {
      running = false;
    }
  };

  const receipt = async (
    execute: WorkspaceExecutor,
    operationId: string,
    action: TemplateReceiptAction,
  ) =>
    settle(
      await execute<TemplateSendResult>("TICKET_TEMPLATE_RECEIPT", {
        operation_id: operationId,
        ticket_id: ticketId,
        action,
      }),
    );

  return {
    pending,
    send: (
      execute: WorkspaceExecutor,
      template: Pick<ApprovedTemplate, "id">,
      variables: string[],
    ) =>
      once(async () => {
        const operationId = newId();
        try {
          if (pending() !== null) return { state: "UNKNOWN" };
          storage().setItem(key, operationId);
          if (pending() !== operationId) return { state: "STORAGE" };
        } catch {
          return { state: "STORAGE" };
        }
        try {
          return settle(
            await execute<TemplateSendResult>("TICKET_TEMPLATE_SEND", {
              operation_id: operationId,
              ticket_id: ticketId,
              template_id: template.id,
              variables,
            }),
          );
        } catch (cause) {
          const reason = rejected.get(
            (cause as { status?: unknown } | null)?.status,
          );
          if (!reason) return { state: "UNKNOWN" };
          try {
            const outcome = await receipt(
              execute,
              operationId,
              "CANCEL_IF_UNADMITTED",
            );
            return outcome.state === "NOT_SENT" &&
              outcome.reason === "CANCELLED"
              ? { state: "NOT_SENT", reason }
              : outcome;
          } catch {
            return { state: "UNKNOWN" };
          }
        }
      }),
    /** Reads the result. CANCEL_IF_UNADMITTED also ends an operation that never arrived. */
    check: (
      execute: WorkspaceExecutor,
      action: TemplateReceiptAction = "LOOKUP",
    ) =>
      once(async () => {
        try {
          const operationId = pending();
          if (operationId === null)
            return { state: "NOT_SENT", reason: "CANCELLED" };
          return await receipt(execute, operationId, action);
        } catch {
          return { state: "UNKNOWN" };
        }
      }),
  };
}

export type TemplatePart = { text: string } | { variable: number };

/** Splits the approved text at its numbered placeholders. */
export function templateParts(body: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  let end = 0;
  for (const match of body.matchAll(/\{\{\s*(\d+)\s*\}\}/gu)) {
    if (match.index > end) parts.push({ text: body.slice(end, match.index) });
    parts.push({ variable: Number(match[1]) });
    end = match.index + match[0].length;
  }
  if (end < body.length) parts.push({ text: body.slice(end) });
  return parts;
}

/** The server accepts one line without hidden characters or outer spaces. */
export const cleanVariable = (value: string) =>
  value
    .replace(/\s+/gu, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/^\p{Z}+|\p{Z}+$/gu, "");

/** Providers store names such as "appointment_reminder". */
export function templateLabel(name: string) {
  const words = name.replace(/_+/gu, " ").trim();
  return words ? words[0]!.toLocaleUpperCase("en") + words.slice(1) : name;
}
