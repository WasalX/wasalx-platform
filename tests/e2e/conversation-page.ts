import { conversationFromTicket } from "../../lib/conversation-list";
import type {
  Conversation,
  ConversationPage,
} from "../../lib/conversations-contract";
import type { InboxTicket } from "../../lib/inbox-contract";

/** A CONVERSATION_LIST answer for synthetic cases. Without a preview a row shows the case title. */
export function conversationPage(
  tickets: readonly InboxTicket[],
  nextCursor: string | null = null,
  groups: readonly Conversation[] = [],
): ConversationPage {
  const items = [...tickets.map(conversationFromTicket), ...groups];
  const open = items.filter((item) => !item.closed);
  return {
    items,
    next_cursor: nextCursor,
    counts: {
      all: open.length,
      waiting: open.filter((item) => item.waiting_since).length,
      mine: open.filter((item) => item.mine).length,
    },
  };
}
