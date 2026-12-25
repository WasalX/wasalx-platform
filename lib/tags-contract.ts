/** Conversation tags and conversation fields, served by POST /api/inbox. */
export type TagRow = {
  id: string;
  name: string;
  used: number;
  version: string;
};
export type TagList = {
  items: TagRow[];
  next_cursor: string | null;
  can_manage: boolean;
};

export type FieldType = "text" | "choice" | "date";
export type FieldDefinition = {
  name: string;
  type: FieldType;
  /** At least one entry for "choice", empty for every other type. */
  choices: string[];
  required: boolean;
  active: boolean;
};
export type FieldRow = FieldDefinition & { id: string; version: string };
export type FieldList = { items: FieldRow[]; can_manage: boolean };

/** Dates use YYYY-MM-DD. Fields without an answer are absent. */
export type FieldValues = Record<string, string>;

export type TagInputs = {
  TAG_LIST: { cursor?: string; limit?: number };
  TAG_CREATE: { operation_id: string; name: string };
  TAG_SAVE: {
    operation_id: string;
    tag_id: string;
    expected_version: string;
    name: string;
  };
  TAG_DELETE: {
    operation_id: string;
    tag_id: string;
    expected_version: string;
  };
  /** Replaces all tags of the conversation. Only existing tag names are accepted. */
  CONVERSATION_TAGS_SAVE: {
    operation_id: string;
    ticket_id: string;
    tags: string[];
  };
  FIELD_LIST: Record<string, never>;
  FIELD_CREATE: { operation_id: string } & FieldDefinition;
  FIELD_SAVE: {
    operation_id: string;
    field_id: string;
    expected_version: string;
  } & FieldDefinition;
  FIELD_DELETE: {
    operation_id: string;
    field_id: string;
    expected_version: string;
  };
  CONVERSATION_FIELDS_SHOW: { ticket_id: string };
  /** Changes only the fields that are sent. An empty value clears an optional field. */
  CONVERSATION_FIELDS_SAVE: {
    operation_id: string;
    ticket_id: string;
    values: FieldValues;
  };
};

/** updated_at is the conversation version that the next REPLY or UPDATE must send as expected_updated_at. */
export type ConversationTagsResult = {
  state: "APPLIED";
  ticket_id: string;
  operation_id: string;
  tags: string[];
  updated_at: string;
};
export type ConversationFieldsResult = {
  state: "APPLIED";
  ticket_id: string;
  operation_id: string;
};

/**
 * Result of a workspace setup write: id is the changed row.
 * After an unknown result, ask SETUP_RECEIPT with the same operation_id and kind. cancel_if_missing also blocks a late original.
 * CONVERSATION_TAGS_SAVE and CONVERSATION_FIELDS_SAVE use the conversation RECEIPT operation instead.
 */
export type SetupResult = { state: "APPLIED"; id: string };
export type SetupReceiptInput = {
  operation_id: string;
  kind: string;
  cancel_if_missing?: boolean;
};
export type SetupReceipt =
  SetupResult | { state: "UNKNOWN" } | { state: "CANCELLED" };
