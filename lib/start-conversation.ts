import { parseInboxCreatePending } from "./inbox-contract.ts";
import type {
  StartConversationInput,
  TemplateReceiptAction,
  TemplateSendResult,
} from "./start-conversation-contract.ts";

export const startStorageKey = (scope: string) =>
  `wasalx:conversation-start:${scope}`;
export const createStorageKey = (scope: string) =>
  `wasalx:inbox-create:${scope}`;

export type PendingOperation = { operation_id: string };
/** A stored reference that cannot be read must block new sends, not allow them. */
export type StoredPending = PendingOperation | "UNREADABLE" | null;

type Execute = <T>(
  operation: string,
  input: Record<string, unknown>,
) => Promise<T>;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** INVALID: the request was refused before anything was admitted.
 * NO_STORAGE: the recovery reference could not be kept, so nothing was sent. */
export type StartOutcome =
  TemplateSendResult | { state: "INVALID" } | { state: "NO_STORAGE" };

export function readPending(store: () => Store, key: string): StoredPending {
  try {
    return parseInboxCreatePending(store().getItem(key));
  } catch {
    return "UNREADABLE";
  }
}

/** Accept only an answer of the contract. Everything else is an unknown outcome. */
function settled(value: unknown): TemplateSendResult {
  const result = (value ?? {}) as Partial<
    Record<"state" | "ticket_number" | "effect" | "reason", unknown>
  > & { terminal?: unknown };
  if (
    (result.state === "APPLIED" || result.state === "EXISTING") &&
    typeof result.ticket_number === "string" &&
    result.ticket_number
  )
    return value as TemplateSendResult;
  if (
    result.state === "NOT_APPLIED" &&
    result.terminal === true &&
    result.effect === "NONE"
  )
    return value as TemplateSendResult;
  return { state: "UNKNOWN" };
}

/** Sends one conversation start. The reference is kept before the request leaves and
 * is removed only by a final answer, so a second call never reaches the server. */
export async function sendConversationStart(options: {
  execute: Execute;
  input: StartConversationInput;
  key: string;
  store: () => Store;
  /** False after the person or workspace changed; the reference then stays. */
  current?: () => boolean;
}): Promise<StartOutcome> {
  const { execute, input, key, store, current = () => true } = options;
  if (readPending(store, key) !== null) return { state: "UNKNOWN" };
  try {
    store().setItem(key, JSON.stringify({ operation_id: input.operation_id }));
  } catch {
    return { state: "NO_STORAGE" };
  }
  let outcome: StartOutcome;
  try {
    outcome = settled(await execute("CONVERSATION_START", input));
  } catch (error) {
    // The server checks the whole request before it stores or sends anything.
    outcome = {
      state:
        (error as { status?: number } | null)?.status === 400
          ? "INVALID"
          : "UNKNOWN",
    };
  }
  if (!current()) return { state: "UNKNOWN" };
  if (outcome.state !== "UNKNOWN") store().removeItem(key);
  return outcome;
}

/** Asks for the result of the kept operation. It never sends again. */
export async function checkConversationStart(options: {
  action: TemplateReceiptAction;
  execute: Execute;
  key: string;
  pending: PendingOperation;
  store: () => Store;
  current?: () => boolean;
}): Promise<TemplateSendResult> {
  const {
    action,
    execute,
    key,
    pending,
    store,
    current = () => true,
  } = options;
  try {
    const result = settled(
      await execute("CONVERSATION_START_RECEIPT", {
        operation_id: pending.operation_id,
        action,
      }),
    );
    if (!current()) return { state: "UNKNOWN" };
    if (result.state !== "UNKNOWN") store().removeItem(key);
    return result;
  } catch {
    return { state: "UNKNOWN" };
  }
}

/** E.164 from what a person types or pastes, or null when it is not one. */
export function customerPhone(value: string): string | null {
  const phone = value
    .replace(/[٠-٩]/gu, (digit) => String(digit.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/gu, (digit) => String(digit.charCodeAt(0) - 0x6f0))
    .replace(/[\p{Z}\p{Cf}().-]/gu, "")
    .replace(/^00/u, "+");
  return /^\+[1-9][0-9]{6,14}$/u.test(phone) ? phone : null;
}

/** Template values and names take one line without control or format characters. */
export const plainText = (value: string) =>
  value
    .replace(/\p{Cc}+/gu, " ")
    .replace(/\p{Cf}/gu, "")
    .replace(/^\p{Z}+|\p{Z}+$/gu, "");

export type TemplatePart = { text: string } | { variable: number };
/** Approved text split at its numbered {{1}} placeholders; variables count from 0. */
export function templateParts(body: string): TemplatePart[] {
  return body
    .split(/(\{\{[0-9]{1,2}\}\})/u)
    .filter(Boolean)
    .map((part) => {
      const number = /^\{\{([0-9]{1,2})\}\}$/u.exec(part)?.[1];
      return number ? { variable: Number(number) - 1 } : { text: part };
    });
}
