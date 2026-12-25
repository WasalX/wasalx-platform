/** Saved replies, served by POST /api/inbox. SETUP_RECEIPT in tags-contract recovers an unknown write. */
export type SavedReplyLanguage = "en" | "ar" | null;

/** Resolved by the composer, never by the server. */
export const savedReplyPlaceholders = [
  "{customer}",
  "{agent}",
  "{case}",
] as const;

export type SavedReplyDraft = {
  name: string;
  /** Empty when the reply has no shortcut. */
  shortcut: string;
  /** Plain text, up to 4096 characters. */
  body: string;
  language: SavedReplyLanguage;
  /** Empty means every team. */
  team_ids: string[];
  active: boolean;
};
export type SavedReplyRow = SavedReplyDraft & { id: string; version: string };
export type SavedReplyList = {
  items: SavedReplyRow[];
  next_cursor: string | null;
  can_manage: boolean;
};

export type SavedReplyInputs = {
  /** Send team_id from the composer: it returns only active replies that the team can use. */
  SAVED_REPLY_LIST: {
    query?: string;
    team_id?: string;
    cursor?: string;
    limit?: number;
  };
  SAVED_REPLY_CREATE: { operation_id: string } & SavedReplyDraft;
  SAVED_REPLY_SAVE: {
    operation_id: string;
    reply_id: string;
    expected_version: string;
  } & SavedReplyDraft;
  SAVED_REPLY_DELETE: {
    operation_id: string;
    reply_id: string;
    expected_version: string;
  };
};
