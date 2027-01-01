export type MailboxConfig = {
  email: string;
  name: string;
  team_id: string;
  inbound: {
    host: string;
    port: number;
    user: string;
    folder: string;
    security: "TLS" | "STARTTLS";
  };
  outbound: {
    host: string;
    port: number;
    user: string;
    security: "TLS" | "STARTTLS";
  };
};
export type MailboxRow = {
  oauth_provider?: MailboxProvider;
  id: string;
  config: MailboxConfig;
  version: string;
  active: boolean;
  editable: boolean;
  team_name: string | null;
  inbound_credential_configured: boolean;
  outbound_credential_configured: boolean;
  verification: "NOT_VERIFIED" | "RUNNING" | "VERIFIED" | "FAILED" | "UNKNOWN";
  verification_operation_id: string | null;
  verification_version: string | null;
  verification_completed_at?: string | null;
};
const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u;
// The instant a verified row completed verification, or null when absent or not a UTC ISO instant.
export function verificationCompletedAt(row: MailboxRow): string | null {
  const value =
    row.verification === "VERIFIED" ? row.verification_completed_at : null;
  return typeof value === "string" &&
    UTC_INSTANT.test(value) &&
    !Number.isNaN(Date.parse(value))
    ? value
    : null;
}
/** A saved password stays with one user on one server; the add-on refuses to reuse it anywhere else. */
export function keepsSavedPassword(
  saved: { host: string; user: string } | undefined,
  next: { host: string; user: string },
): boolean {
  return (
    saved !== undefined &&
    saved.host.trim().toLowerCase() === next.host.trim().toLowerCase() &&
    saved.user.trim() === next.user.trim()
  );
}
export type MailboxOperation =
  | "MAILBOX_LIST"
  | "MAILBOX_SHOW"
  | "MAILBOX_CREATE"
  | "MAILBOX_SAVE"
  | "MAILBOX_VERIFY_START"
  | "MAILBOX_VERIFY_STATUS"
  | "MAILBOX_VERIFY_RECHECK"
  | "MAILBOX_ACTIVATE"
  | "MAILBOX_PAUSE"
  | "MAILBOX_RECEIPT"
  | "MAILBOX_SIGNATURE_SHOW"
  | "MAILBOX_SIGNATURE_SAVE";
export type MailboxExecute = <T>(
  operation: MailboxOperation,
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<T>;

export const mailboxProviders = ["google_workspace", "microsoft_365"] as const;
export type MailboxProvider = (typeof mailboxProviders)[number];

export type MailboxPage = {
  items: MailboxRow[];
  next_cursor: string | null;
  can_create: boolean;
  mail_ready: boolean;
  /** Intersection of allowed native enrollment and configured portal OAuth. */
  oauth_providers?: MailboxProvider[];
};

export function availableMailboxProviders(value: unknown): MailboxProvider[] {
  if (!Array.isArray(value) || value.length > mailboxProviders.length)
    return [];
  const supported = mailboxProviders.filter((provider) =>
    value.includes(provider),
  );
  return supported.length === value.length ? supported : [];
}

/** Only the verified SHOW projection identifies a provider. Never infer it from an address or host. */
export function mailboxProvider(row: MailboxRow): MailboxProvider | null {
  if (
    row.editable !== false ||
    row.inbound_credential_configured !== false ||
    row.outbound_credential_configured !== false ||
    typeof row.id !== "string" ||
    !/^[1-9][0-9]{0,15}$/u.test(row.id)
  )
    return null;
  return (
    mailboxProviders.find((provider) => row.oauth_provider === provider) ?? null
  );
}

export function mailboxEnrollment(
  { email, name, team_id }: MailboxConfig,
  oauth_provider: MailboxProvider,
) {
  return { config: { email, name, team_id, oauth_provider } };
}
