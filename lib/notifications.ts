/** One stored alert, with its text ready in both languages. */
export type StoredAlert = {
  id: string;
  category: string;
  view: string;
  target: { tab?: string; connection?: string; ticket?: string } | null;
  raised_at: string;
  read_at: string | null;
  resolved_at: string | null;
  text: Record<"en" | "ar", { title: string; body: string }>;
};

export type StoredAlertPage = {
  items: StoredAlert[];
  next_cursor: string | null;
  unread: number;
};

export type AlertPreference = {
  kind: string;
  category: string;
  label: Record<"en" | "ar", string>;
  inApp: boolean;
  email: boolean;
};
