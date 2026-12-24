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
export type WaitingSummary = {
  teams: WaitingTeam[];
  totals: {
    waiting: number;
    open: number;
    unassigned: number;
    answered_today: number;
  };
  longest: WaitingConversation[];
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
};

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
export type RatingSaveInput = Omit<
  RatingSettings,
  "version" | "can_manage"
> & {
  operation_id: string;
  expected_version: string;
};
export type RatingSaveResult = { state: "APPLIED"; version: string };
