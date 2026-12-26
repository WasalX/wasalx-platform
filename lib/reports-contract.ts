export type WaitingOperation = "WAITING_SUMMARY";
export type ReportOperation = "REPORT_SUMMARY";
export type RatingOperation = "RATING_SHOW" | "RATING_SAVE";

export type WaitingTeam = {
  id: string;
  name: string;
  waiting: number;
  open: number;
  unassigned: number;
  longest_wait_since: string | null;
};
export type WaitingConversation = {
  id: string;
  kind: "private" | "group" | "email" | "other";
  name: string;
  ticket_number: string;
  waiting_since: string;
  team: string | null;
  owner: string | null;
};
export type WaitingPerson = {
  id: string;
  name: string;
  /** Open conversations they own in the teams of this summary. */
  open: number;
  available: boolean;
};
export type WaitingSummary = {
  teams: WaitingTeam[];
  totals: {
    waiting: number;
    open: number;
    unassigned: number;
    answered_today: number;
  };
  longest: WaitingConversation[];
  /**
   * People who can own a conversation, those with the most open ones first, and
   * how many there are in all. Agents and older add-ons get neither.
   */
  people?: WaitingPerson[];
  people_total?: number;
};

export const REPORT_MAXIMUM_DAYS = 92;
/** Dates are inclusive calendar days (YYYY-MM-DD) in the workspace time zone. */
export type ReportInput = { from: string; to: string; team_id?: string };
export type ReportSummary = {
  timezone: string;
  totals: {
    /** Conversations with a customer message in the period. */
    conversations: number;
    /** Those of them that also got an answer in the period. */
    answered: number;
    closed: number;
    first_reply_median_seconds: number | null;
    /**
     * First replies in the period to which a reply target applied, and those of
     * them that met it. Zammad measures only the first case of a WhatsApp chat.
     * Older add-ons leave both out.
     */
    first_replies_with_target?: number;
    first_replies_within_target?: number;
    close_median_seconds: number | null;
    rating_average: number | null;
    rating_count: number;
  };
  by_day: Array<{
    date: string;
    received: number;
    answered: number;
    closed: number;
  }>;
  by_team: Array<{
    id: string;
    name: string;
    conversations: number;
    first_reply_median_seconds: number | null;
    closed: number;
  }>;
  by_agent: Array<{
    id: string;
    name: string;
    replies: number;
    closed: number;
    rating_average: number | null;
  }>;
  /** The most used tags of the conversations with a customer message in the period. Older add-ons leave them out. */
  top_tags?: Array<{ name: string; conversations: number }>;
};

/** Whole percent of first replies that met their reply target, or null when none had one. */
export function withinTarget({
  first_replies_with_target: all,
  first_replies_within_target: met,
}: ReportSummary["totals"]) {
  // Rounded down, so 100% always means every reply.
  return all && met !== undefined ? Math.floor((met * 100) / all) : null;
}

export const RATING_MAXIMUM_DELAY_MINUTES = 60;
export const RATING_MAXIMUM_QUESTION_LENGTH = 500;
export type RatingSettings = {
  enabled: boolean;
  question_en: string;
  question_ar: string;
  delay_minutes: number;
  /** An empty list means every team. */
  team_ids: string[];
  version: string;
  can_manage: boolean;
};
export type RatingSaveInput = Omit<RatingSettings, "version" | "can_manage"> & {
  operation_id: string;
  expected_version: string;
};
export type RatingSaveResult = { state: "APPLIED"; version: string };
