/** Shapes of the group chat operations that its screens share. */
export type Page<T> = { items: T[]; next_cursor: string | null };
export type GroupUpload = {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
};
export type GroupParticipant = {
  id: string;
  name: string;
  phone: string | null;
  mention_token: string;
};
export type GroupDeliveryState =
  | "QUEUED"
  | "CLAIMED"
  | "SENDING"
  | "SENT"
  | "DELIVERED"
  | "READ"
  | "FAILED_RETRYABLE"
  | "FAILED_TERMINAL"
  | "OUTCOME_UNKNOWN"
  | "BLOCKED";
export type Group = {
  id: string;
  name: string;
  access_scope: "MY" | "TEAM" | "UNASSIGNED" | "ALL";
  unread_count: number;
  participant_count?: number | null;
  /** Older servers leave this out. */
  details?: { owner: string | null; tags: string[]; note: string | null };
  send_available: boolean;
  reactions_available: boolean;
  media_capabilities: {
    accepted: { mime_type: string; maximum_bytes: number }[];
    voice_recording: boolean;
    maximum_files: number;
    maximum_total_bytes: number;
  };
};
export type GroupMessage = {
  id: string;
  participant_name: string | null;
  sender_phone: string | null;
  message_text: string | null;
  provider_timestamp: string;
  from_me: boolean;
  latest_mutation: "EDITED" | "REVOKED" | null;
  quote_allowed: boolean;
  ticket_creatable: boolean;
  quoted_message: { id: string; author: string; text: string | null } | null;
  quote_unavailable?: boolean;
  delivery_state: GroupDeliveryState | null;
  delivery_hold_reason: string | null;
  reaction_active_emoji: string | null;
  reaction_delivery_state: GroupDeliveryState | null;
  media_kind: "image" | "video" | "audio" | "document" | null;
  media_filename: string | null;
  media_mime_type: string | null;
  media_available: boolean;
};
/** A note for staff. It never goes to WhatsApp. */
export type GroupNote = {
  id: string;
  author: string;
  text: string;
  created_at: string;
};
/** Older servers leave the notes out; then the chat has none. */
export type GroupMessagePage = Page<GroupMessage> & { notes?: GroupNote[] };
export type GroupTicket = {
  ticket_number: string;
  title: string;
  owner: string | null;
  team: string;
  state_category: "OPEN" | "CLOSED";
  links: { message_id: string }[];
};
