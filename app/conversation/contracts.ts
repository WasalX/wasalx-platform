import type { ReactNode, Ref } from "react";
import type { IconName } from "../MarketingIcon";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import type {
  Conversation,
  MessageDeliveryState,
} from "../../lib/conversations-contract";
import type { InboxDetail } from "../../lib/inbox-contract";

/** Props shared by the private, email and group conversation screens. */
export type MenuAction = {
  id: string;
  icon?: IconName;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  /** Shown beside the label. In the composer's send menu Ctrl or Cmd with Enter runs "mod+enter". */
  shortcut?: "enter" | "mod+enter";
  onSelect: () => void;
};

export type MessageBubbleProps = {
  /** Customer messages stand at the start; team, bot and notes at the end. */
  side: "customer" | "team" | "bot" | "note";
  author?: string;
  /** Groups: the sender's small avatar. It keeps its space while showAuthor is false. */
  avatar?: ReactNode;
  /** Shown only when the author changes. */
  showAuthor?: boolean;
  /** Email subject line and recipients, folded away by default. */
  overline?: ReactNode;
  children: ReactNode;
  time: string;
  /** The exact instant and its full date, for the hover text and other tools. */
  moment?: { iso: string; label: string };
  delivery?: MessageDeliveryState | null;
  quote?: { author: string; text: string; onOpen?: () => void };
  /** Photos, files and voice notes. */
  attachments?: ReactNode;
  /** Email shows its files after the text; elsewhere the text is the caption. */
  filesLast?: boolean;
  /** Under the bubble: case chips, "Not sent" with its retry, reactions. */
  footer?: ReactNode;
  menu?: readonly MenuAction[];
  highlighted?: boolean;
  id?: string;
};

export type ThreadMarkerProps = {
  kind: "day" | "new" | "event";
  children: ReactNode;
};

export type ConversationHeaderProps = {
  name: string;
  group?: boolean;
  /** Waiting time, bot or closed state, then the case number. */
  status?: ReactNode;
  headingRef?: Ref<HTMLHeadingElement>;
  onBack: () => void;
  actions?: ReactNode;
  menu?: readonly MenuAction[];
  onDetails?: () => void;
  detailsOpen?: boolean;
};

export type ComposerProps = {
  id: string;
  mode: "reply" | "note";
  /** Leave out where notes do not exist. */
  onModeChange?: (mode: "reply" | "note") => void;
  replyDisabled?: boolean;
  /** The note can be opened although the reply is `disabled`. */
  noteOpen?: boolean;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder: string;
  label: string;
  maxLength?: number;
  canSend: boolean;
  /** Shown as text, never only by a disabled button. */
  blockedReason?: string;
  busy: boolean;
  disabled: boolean;
  /** For example "Send and close". */
  sendMenu?: readonly MenuAction[];
  /** Quick reply chips, quote, staged files, warnings. */
  above?: ReactNode;
  /** The attach button; it stands before the saved replies. */
  attachTool?: ReactNode;
  /** Icon buttons after the saved replies: emoji, mention. */
  tools?: ReactNode;
  /** One icon button that phones keep inside the text box, such as saved replies. */
  quickTool?: ReactNode;
  /** The record button: phones show it in place of Send while there is nothing to send. */
  voiceTool?: ReactNode;
  /** Replaces the text field, for example while recording. */
  replacement?: ReactNode;
  inputRef?: Ref<HTMLTextAreaElement>;
};

export type SavedReplyPickerProps = {
  execute: WorkspaceExecutor;
  teamId?: string;
  values: { customer: string; agent: string; case: string };
  disabled?: boolean;
  /** Receives the text with its placeholders filled. */
  onPick: (text: string) => void;
};

export type TemplateReplyProps = {
  execute: WorkspaceExecutor;
  recoveryScope: string;
  ticketId: string;
  canWrite: boolean;
  onSent: () => void;
};

export type ConversationDetailsProps = {
  execute: WorkspaceExecutor;
  detail: InboxDetail;
  canWrite: boolean;
  busy: boolean;
  onOwnerChange: (ownerId: string) => void;
  onTeamChange: (teamId: string) => void;
  onStateChange: (stateId: string) => void;
  /** Reload the conversation after tags or fields were saved. */
  onChanged: () => void;
  onClose: () => void;
  /** Keeps an unknown save apart per workspace and person across a reload. Without it, only while the panel is open. */
  recoveryScope?: string;
  /** The help desk account of the signed-in person, so their own name reads "You". */
  currentOwnerId?: string | null;
};

export type NewConversationProps = {
  execute: WorkspaceExecutor;
  recoveryScope: string;
  onOpened: (ticketNumber: string) => void;
  onClose: () => void;
  /** The server decides; false hides every way to write. */
  canWrite: boolean;
  /** Sent with the files of a new case, which do not go through `execute`. */
  mutationHeaders?: Record<string, string>;
  /** Not used: the dialog holds the case form itself. */
  onNewCase?: () => void;
};

export type ConversationListProps = {
  execute: WorkspaceExecutor;
  scope: string;
  active: boolean;
  canWrite: boolean;
  selected: { ticket: string | null; group: string | null };
  onOpen: (conversation: Conversation) => void;
  onNew?: () => void;
  /** The denied state names the owner's own next step. */
  owner?: boolean;
  /** Shown above the conversations, for example an unconfirmed new conversation. */
  notice?: ReactNode;
  onOpenTeamAccess?: () => void;
  /** Opens the search across messages, cases and files. */
  onSearch: () => void;
};
