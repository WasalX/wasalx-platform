import { can, type TenantRole } from "./rbac.js";

/** Workspace setup lists. can_manage says who may change them; hours and targets also need settings:read. */
export const SETUP_LISTS = [
  "TAG_LIST",
  "FIELD_LIST",
  "SAVED_REPLY_LIST",
  "HOURS_LIST",
  "TARGET_LIST",
] as const;
/** Workspace setup changes. They need settings:write and recent strong authentication; SETUP_RECEIPT recovers their outcome. */
export const SETUP_WRITES = [
  "TAG_CREATE",
  "TAG_SAVE",
  "TAG_DELETE",
  "FIELD_CREATE",
  "FIELD_SAVE",
  "FIELD_DELETE",
  "SAVED_REPLY_CREATE",
  "SAVED_REPLY_SAVE",
  "SAVED_REPLY_DELETE",
  "HOURS_CREATE",
  "HOURS_SAVE",
  "HOURS_DELETE",
  "TARGET_CREATE",
  "TARGET_SAVE",
  "TARGET_DELETE",
  "TARGET_ALERTS_SAVE",
  "RATING_SAVE",
] as const;

const managed = new Set<string>([
  ...SETUP_LISTS,
  "TARGET_ALERTS_SHOW",
  "RATING_SHOW",
]);
const writes = new Set<string>(SETUP_WRITES);

export function changesWorkspaceSetup({
  operation,
  input,
}: {
  operation: string;
  input: Record<string, unknown>;
}) {
  return (
    writes.has(operation) ||
    (operation === "SETUP_RECEIPT" && input.cancel_if_missing === true)
  );
}

/** The native account may hold a wider permission than the portal role, so both must agree. */
export function limitSetupManagement(
  operation: string,
  result: unknown,
  role: TenantRole,
) {
  return managed.has(operation) && result && typeof result === "object"
    ? {
        ...result,
        can_manage:
          (result as { can_manage?: unknown }).can_manage === true &&
          can(role, "settings:write"),
      }
    : result;
}

const TEAM_CHANGES = new Set(["TEAM_CREATE", "TEAM_SAVE", "TEAM_GRANT_SAVE"]);
const EMAIL_CHANGES = new Set([
  "MAILBOX_CREATE",
  "MAILBOX_SAVE",
  "MAILBOX_VERIFY_START",
  "MAILBOX_VERIFY_RECHECK",
  "MAILBOX_ACTIVATE",
  "MAILBOX_PAUSE",
  "MAILBOX_SIGNATURE_SAVE",
]);
const RECEIPTS = new Set(["SETUP_RECEIPT", "TEAM_RECEIPT", "MAILBOX_RECEIPT"]);
const TARGETS = [
  "tag_id",
  "field_id",
  "reply_id",
  "hours_id",
  "target_id",
  "team_id",
  "member_id",
  "mailbox_id",
];
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** The audit entry of one saved change: which operation on which record, never its content. */
export function setupAuditEvent(
  { operation, input }: { operation: string; input: Record<string, unknown> },
  result: unknown,
) {
  const kind = RECEIPTS.has(operation) ? input.kind : operation;
  const action =
    typeof kind !== "string"
      ? null
      : writes.has(kind)
        ? "settings.conversation_setup_changed"
        : TEAM_CHANGES.has(kind)
          ? "team.support_team_changed"
          : EMAIL_CHANGES.has(kind)
            ? "settings.customer_email_changed"
            : null;
  const outcome =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  if (
    !action ||
    outcome.state !== "APPLIED" ||
    typeof input.operation_id !== "string" ||
    !UUID.test(input.operation_id)
  )
    return null;
  const targets = TARGETS.flatMap((key) => {
    const value = outcome[key] ?? input[key];
    return typeof value === "string" &&
      (/^[1-9][0-9]{0,15}$/u.test(value) || UUID.test(value))
      ? [[key, value]]
      : [];
  });
  return {
    action,
    value: {
      operation: kind,
      operation_id: input.operation_id.toLowerCase(),
      ...Object.fromEntries(targets),
    },
  };
}
