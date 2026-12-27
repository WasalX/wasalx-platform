import {
  messageTemplateEditable,
  type MessageTemplateContent,
  type MessageTemplateSubmission,
} from "../packages/core/src/message-template-contract.ts";

export type TemplateStateId =
  | "draft"
  | "sending"
  | "unknown"
  | "failed"
  | "review"
  | "approved"
  | "rejected"
  | "paused"
  | "disabled"
  | "limited"
  | "archived"
  | "deleted"
  | "other";

const byStatus: Readonly<Record<string, TemplateStateId>> = {
  APPROVED: "approved",
  PENDING: "review",
  IN_APPEAL: "review",
  REJECTED: "rejected",
  PAUSED: "paused",
  DISABLED: "disabled",
  LIMIT_EXCEEDED: "limited",
  ARCHIVED: "archived",
  DELETED: "deleted",
  PENDING_DELETION: "deleted",
};

/** One word for a template on one number. A lost or running request comes before Meta's older answer. */
export function templateState(
  submission: MessageTemplateSubmission | undefined,
): TemplateStateId {
  if (!submission) return "draft";
  if (submission.state === "RUNNING") return "sending";
  if (submission.state === "OUTCOME_UNKNOWN") return "unknown";
  if (submission.status) return byStatus[submission.status] ?? "other";
  return submission.state === "FAILED" ? "failed" : "other";
}

/** What can be asked of Meta next for one number. */
export function templateActions(
  submission: MessageTemplateSubmission | undefined,
) {
  const state = templateState(submission);
  if (!submission || state === "failed")
    return { send: "new" as const, check: false };
  if (state === "sending") return { send: null, check: false };
  if (state === "unknown") return { send: null, check: true };
  if (submission.status === "DELETED")
    return { send: "new" as const, check: true };
  const pending = !submission.current || submission.state === "FAILED";
  return {
    send:
      pending && messageTemplateEditable(submission.status)
        ? ("change" as const)
        : null,
    check: true,
  };
}

/** The message as a customer reads it, with the samples in its blanks. */
export function templatePreview(
  content: Pick<MessageTemplateContent, "body" | "examples">,
): Array<{ text: string; blank: boolean }> {
  return content.body
    .split(/(\{\{[1-9][0-9]?\}\})/u)
    .filter(Boolean)
    .map((part) => {
      const index = /^\{\{(\d+)\}\}$/u.exec(part)?.[1];
      return index
        ? {
            text: content.examples[Number(index) - 1]?.trim() || part,
            blank: true,
          }
        : { text: part, blank: false };
    });
}

/** Meta's names allow only these characters, so typing "Order ready" writes order_ready. */
export const templateName = (value: string) =>
  value
    .toLowerCase()
    .replace(/[\s-]+/gu, "_")
    .replace(/[^a-z0-9_]/gu, "")
    .slice(0, 512);

const FAILURES = new Set([
  "TEMPLATE_NAME_USED",
  "TEMPLATE_NAME_LOCKED",
  "TEMPLATE_CHANGED",
  "TEMPLATE_BUSY",
  "TEMPLATE_CATEGORY_LOCKED",
  "TEMPLATE_STATUS_LOCKED",
  "TEMPLATE_CHECK_FIRST",
  "TEMPLATE_NUMBER_UNAVAILABLE",
  "TEMPLATE_CHECK_UNAVAILABLE",
  "TEMPLATE_SENT",
]);

export function failureKey(code: unknown) {
  return `messageTemplates.failure.${typeof code === "string" && FAILURES.has(code) ? code : "other"}`;
}

export function languageName(code: string, locale: "en" | "ar") {
  try {
    return (
      new Intl.DisplayNames([locale], { type: "language" }).of(
        code.replaceAll("_", "-"),
      ) ?? code
    );
  } catch {
    return code;
  }
}
