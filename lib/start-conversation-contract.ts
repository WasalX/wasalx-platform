/** Start a WhatsApp conversation from an official number, or send an approved
 * template in an open case whose customer window is closed.
 * Template ids are opaque: send back exactly what the list returned. */
export type StartConversationOperation =
  | "CONVERSATION_START_OPTIONS"
  | "CONVERSATION_START"
  | "CONVERSATION_START_RECEIPT"
  | "TICKET_TEMPLATE_LIST"
  | "TICKET_TEMPLATE_SEND"
  | "TICKET_TEMPLATE_RECEIPT";

export type ApprovedTemplate = {
  id: string;
  name: string;
  language: string;
  /** Approved text with numbered {{1}} placeholders. */
  body: string;
  variables: number;
};
export type StartConversationOptionsInput = {
  connection_id?: string;
  query?: string;
};
export type StartConversationOptions = {
  /** `templates` is false when the number cannot start a conversation now. */
  connections: {
    id: string;
    name: string;
    phone: string | null;
    templates: boolean;
  }[];
  /** The number the templates belong to. */
  connection_id: string | null;
  templates_state: "READY" | "UNAVAILABLE";
  templates: ApprovedTemplate[];
  teams: { id: string; name: string }[];
};
export type StartConversationInput = {
  operation_id: string;
  connection_id: string;
  /** E.164. Spaces, dashes, brackets and a leading 00 are accepted. */
  to: string;
  customer_name?: string;
  template_id: string;
  variables: string[];
  team_id: string;
};
export type TicketTemplateList = {
  /** Templates are listed only when the customer window is CLOSED. */
  window: "OPEN" | "CLOSED" | "UNKNOWN";
  templates: ApprovedTemplate[];
};
export type TicketTemplateSendInput = {
  operation_id: string;
  ticket_id: string;
  template_id: string;
  variables: string[];
};
/** CANCEL_IF_UNADMITTED closes an operation that never arrived. */
export type TemplateReceiptAction = "LOOKUP" | "CANCEL_IF_UNADMITTED";
export type StartConversationReceiptInput = {
  operation_id: string;
  action?: TemplateReceiptAction;
};
export type TicketTemplateReceiptInput = StartConversationReceiptInput & {
  ticket_id: string;
};

export type TemplateRefusal =
  | "NUMBER_UNAVAILABLE"
  | "CONTACT_UNAVAILABLE"
  /** The person's case exists, but this agent cannot use it. */
  | "CONVERSATION_EXISTS"
  | "TEMPLATE_CHANGED"
  | "PAYMENT_RESPONSIBILITY_REQUIRED"
  | "ACCOUNT_RETIRED"
  | "WINDOW_NOT_CLOSED"
  | "REFUSED"
  | "UNAVAILABLE"
  | "NOT_ADMITTED"
  | "CANCELLED";
export type TemplateSendResult =
  | {
      state: "APPLIED";
      ticket_id: string;
      ticket_number: string;
      /** The provider delivery continues in the background. */
      delivery_state: string;
    }
  /** The person already has an open case. Nothing was sent; open that case. */
  | { state: "EXISTING"; ticket_id: string; ticket_number: string }
  /** Final: nothing was sent and no case was created. */
  | {
      state: "NOT_APPLIED";
      effect: "NONE";
      terminal: true;
      reason: TemplateRefusal;
    }
  /** Ask for the receipt again. Never send with a new operation_id. */
  | { state: "UNKNOWN" };
