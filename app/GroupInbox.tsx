"use client";
import { operatorFailureMessage, operatorLocalFailure } from "../lib/operator-ui";

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { Conversation, ConversationPage } from "../lib/conversations-contract";
import { isAbortError } from "../lib/bot-conversations";
import { formatNumber } from "../lib/i18n/format";
import { ArrivalStatus } from "./conversation/ArrivalStatus";
import { Composer } from "./conversation/Composer";
import { ConversationHeader } from "./conversation/ConversationHeader";
import type { MenuAction } from "./conversation/contracts";
import { notifyConversationsChanged } from "./conversation/conversations-changed";
import { EmojiPicker } from "./conversation/EmojiPicker";
import { GroupDetails } from "./conversation/GroupDetails";
import { firstUnread, groupMentionAppears, joinNotes, mentionAtCaret, mentionUsable } from "./conversation/group-logic";
import { GroupThread } from "./conversation/GroupThread";
import { GroupAttachButton, GroupComposerContext, GroupMentionList, GroupRecording } from "./conversation/GroupComposerParts";
import type { Group, GroupMessage as Message, GroupMessagePage as MessagePage, GroupNote as Note, GroupParticipant as Participant, GroupTicket as Ticket, GroupUpload as Upload, Page } from "./conversation/group-types";
import { onDemand } from "./conversation/on-demand";
import { SavedReplyChips, SavedReplyPicker, useSavedReplies } from "./conversation/SavedReplyPicker";
import { canRecord } from "./conversation/VoiceNote";
import { EmptyNote, IconButton } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { ScrollRegion } from "./tenant-ui";
import { useMediaQuery } from "./use-media-query";
import { useVisibleRefresh } from "./use-visible-refresh";
import "./GroupInbox.css";

const GroupCaseDialog = onDemand(async () => (await import("./conversation/GroupCaseDialog")).GroupCaseDialog);

type SendInput = { group_id: string; request_token: string; message: string;
  reply_to_message_id?: string; mentions: string[]; upload_cache_id: string; upload_store_ids: string[] };
type ActionInput = { group_id: string; message_id: string; request_token: string };
type Writes = {
  GROUP_SEND: SendInput;
  GROUP_REACTION: ActionInput & { emoji?: string; removed?: true };
  GROUP_CREATE_TICKET: ActionInput & { title: string; target_group_id: string };
  GROUP_LINK_TICKET: ActionInput & { ticket_number: string };
};
type Contract = {
  GROUP_CHECK: { input: { group_id?: string }; output: { allowed: true } };
  GROUP_SHOW: { input: { group_id: string }; output: Group };
  GROUP_MESSAGES: { input: { group_id: string; before?: string }; output: MessagePage };
  GROUP_CONTEXT: { input: { group_id: string; message_id: string }; output: MessagePage };
  GROUP_NOTE: { input: { group_id: string; request_token: string; text: string }; output: { note: Note } };
  GROUP_TICKETS: { input: { group_id: string; state: "OPEN" | "CLOSED" | "ALL"; before?: string }; output: Page<Ticket> };
  GROUP_TEAMS: { input: Record<string, never>; output: { id: string; name: string }[] };
  GROUP_PARTICIPANTS: { input: { group_id: string; query: string }; output: Participant[] };
  GROUP_READ: { input: { group_id: string; message_id: string }; output: { acknowledged: true } };
  GROUP_REMOVE_UPLOAD: { input: { group_id: string; upload_cache_id: string; upload_store_id: string }; output: { removed: true } };
  GROUP_RECEIPT: { input: NetworkRecovery & { action: "LOOKUP" | "CANCEL_IF_UNADMITTED" };
    output: { state: "ADMITTED" | "CANCELLED" | "NOT_APPLIED" | "UNKNOWN"; terminal?: boolean } };
  GROUP_TICKET_RECEIPT: { input: SagaRecovery & { action: "LOOKUP" | "CANCEL_IF_UNADMITTED" };
    output: { state: "COMPLETE" | "PARTIAL" | "UNKNOWN" | "NOT_APPLIED" | "CANCELLED"; terminal?: boolean; ticket_number?: string } };
  GROUP_REPAIR_TICKET_LINK: { input: SagaRecovery; output: { state: "COMPLETE" | "PARTIAL" | "UNKNOWN"; ticket_number?: string } };
} & { [K in keyof Writes]: { input: Writes[K]; output: { accepted: true; ticket_number?: string } } };
type Intent = { [K in keyof Writes]: { operation: K; input: Writes[K] } }[keyof Writes];
type NetworkRecovery = { group_id: string; operation_id: string; kind: "SEND" | "REACTION"; target_message_id?: string };
type SagaRecovery = { group_id: string; message_id: string; operation_id: string; kind: "CREATE" | "LINK"; target_ticket_number?: string };
type Recovery = NetworkRecovery | SagaRecovery;
type Draft = { text: string; quote: Message | null; mentions: Participant[]; attachments: Upload[]; cache: string };
type Recording = { instance: MediaRecorder; stream: MediaStream; discard: boolean; send: boolean; group: string; scope: string; timer?: ReturnType<typeof setTimeout> };
// A note has its own text, its own request and its own button handler, so no path leads from it to a send.
// The token belongs to the text: trying the same text again never adds a second note.
type NoteDraft = { text: string; token: string };
const NO_PEOPLE: Participant[] = [], NO_NOTES: Note[] = [];
const emptyDraft = (): Draft => ({ text: "", quote: null, mentions: [], attachments: [], cache: crypto.randomUUID() });
const byId = <T extends { id: string }>(items: T[]) => new Map(items.map(item => [item.id, item]));
const mergeById = <T extends { id: string }>(a: T[], b: T[]) => { const known = byId(a); return [...a, ...b.filter(item => !known.has(item.id))]; };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
export function groupDraftMatchesSend(value: Draft, input: SendInput) {
  return value.text === input.message && value.cache === input.upload_cache_id && value.quote?.id === input.reply_to_message_id
    && JSON.stringify(value.mentions.map(item => item.id)) === JSON.stringify(input.mentions)
    && JSON.stringify(value.attachments.map(item => item.id)) === JSON.stringify(input.upload_store_ids);
}
export function parseGroupRecovery(raw: string | null): Recovery[] {
  if (!raw) return [];
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items) || items.length > 100) throw new Error("Invalid recovery records");
  return items.flatMap((value): Recovery[] => {
    if (!value || typeof value !== "object" || typeof value.group_id !== "string" || typeof value.operation_id !== "string"
      || !uuid.test(value.group_id) || !uuid.test(value.operation_id)) throw new Error("Invalid recovery record");
    const base = { group_id: value.group_id as string, operation_id: value.operation_id as string };
    if (value.kind === "SEND") return [{ ...base, kind: "SEND" }];
    if (value.kind === "REACTION" && typeof value.target_message_id === "string" && uuid.test(value.target_message_id)) return [{ ...base, kind: "REACTION", target_message_id: value.target_message_id }];
    if (typeof value.message_id !== "string" || !uuid.test(value.message_id)) throw new Error("Invalid recovery target");
    if (value.kind === "CREATE") return [{ ...base, kind: "CREATE", message_id: value.message_id }];
    if (value.kind === "LINK" && typeof value.target_ticket_number === "string" && /^[1-9][0-9]{0,15}$/u.test(value.target_ticket_number)) return [{ ...base, kind: "LINK", message_id: value.message_id, target_ticket_number: value.target_ticket_number }];
    throw new Error("Invalid recovery kind");
  });
}


// Owners are never told to ask the owner; a held workspace (503) is unavailable, not missing access.
function groupFailureKey(status: number | undefined, owner: boolean) {
  if (status === 401 || status === 403) return owner ? "groups.deniedOwner" : "groups.denied";
  return status === 503 ? "groups.serviceUnavailable" : "groups.failed";
}

type GroupInboxProps = {
  selectedGroup: string | null; selectedMessage?: string | null; selectGroup: (groupId: string | null) => void;
  selectTicket: (ticketNumber: string) => void; mutationHeaders: Record<string, string>;
  canWrite: boolean; scope: string; recoveryScope: string; active?: boolean; isOwner?: boolean;
  /** Opens the setup of a group; pass it only to people who may change groups. */
  onSetUpGroup?: (groupId: string) => void;
};

export function GroupInbox(props: GroupInboxProps) {
  return <GroupInboxSession key={JSON.stringify([props.scope, props.recoveryScope])} {...props} />;
}

function GroupInboxSession({ selectedGroup, selectedMessage = null, selectGroup, selectTicket, mutationHeaders, canWrite, scope, recoveryScope, active = true, isOwner = false, onSetUpGroup }: GroupInboxProps) {
  const { t, locale, direction } = useI18n();
  const wide = useMediaQuery("(min-width: 1200px)"), phone = useMediaQuery("(max-width: 760px)");
  const deniedKey = groupFailureKey(403, isOwner);
  const [group, setGroup] = useState<Group | null>(null);
  const [messages, setMessages] = useState<Message[]>([]), [older, setOlder] = useState<string | null>(null);
  // Null until the server says that this chat has notes.
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, NoteDraft>>({}), [noteModes, setNoteModes] = useState<Record<string, boolean>>({}), [savingNote, setSavingNote] = useState(false);
  const [tickets, setTickets] = useState<Ticket[]>([]), [ticketCursor, setTicketCursor] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [recovery, setRecovery] = useState<Recovery[]>([]), [recoveryReady, setRecoveryReady] = useState(false);
  const [recoveryStates, setRecoveryStates] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(() => Boolean(selectedGroup)), [settledGroupId, setSettledGroupId] = useState<string | null>(null), [busy, setBusy] = useState(false), [denied, setDenied] = useState(false);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [following, setFollowing] = useState(true), [incoming, setIncoming] = useState(0), [contextMode, setContextMode] = useState(false);
  const [participants, setParticipants] = useState<Participant[]>([]), [participantsFor, setParticipantsFor] = useState<string | null>(null), [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null);
  const participantOpen = mention !== null, participantQuery = mention?.query ?? "";
  const [action, setAction] = useState<{ message: Message; mode: "create" | "link" } | null>(null);
  const [teams, setTeams] = useState<{ id: string; name: string }[]>([]);
  const [recording, setRecording] = useState(false);
  // The operation that is on its way now; its recovery record exists, but nothing is uncertain yet.
  const [pendingOperation, setPendingOperation] = useState<string | null>(null);
  const [newFrom, setNewFrom] = useState<string | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [people, setPeople] = useState<Participant[] | "failed" | null>(null);
  const [detailsColumn, setDetailsColumn] = useState(true), [detailsOverlay, setDetailsOverlay] = useState(false);
  const timeline = useRef<HTMLDivElement>(null), composer = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null), latest = useRef<HTMLLIElement>(null), loadFocus = useRef<Element | null>(null);
  const current = useRef({ group: selectedGroup, scope, active, canWrite, context: selectedMessage });
  const submittedSends = useRef(new Map<string, SendInput>());
  const mounted = useRef(true), inFlight = useRef<Promise<unknown> | null>(null), authorization = useRef(0);
  const deniedGroups = useRef(new Set<string>());
  const groupEpoch = useRef(new Map<string, number>());
  const messageSequence = useRef(0), ticketSequence = useRef(0), participantSequence = useRef(0);
  useLayoutEffect(() => { messageSequence.current++; current.current.context = selectedMessage; }, [active, selectedGroup, selectedMessage, scope]);
  const messagesRef = useRef(messages);
  const [contextTarget, setContextTarget] = useState<{ id: string; sequence: number } | null>(null);
  const [readView, setReadView] = useState<{ groupId: string; sequence: number } | null>(null);
  const unreadSnapshot = useRef(new Set<string>()), readPending = useRef(false), lastRead = useRef("");
  const recorder = useRef<Recording | null>(null);
  const recordingGeneration = useRef(0);
  const recordStarting = useRef(false);
  // The ref is written first, so work that follows an upload reads the draft with its files.
  const draftsRef = useRef(drafts);
  const changeDrafts = useCallback((change: (values: Record<string, Draft>) => Record<string, Draft>) => { draftsRef.current = change(draftsRef.current); setDrafts(draftsRef.current); }, []);
  const noteDraftsRef = useRef(noteDrafts);
  const changeNoteDrafts = useCallback((change: (values: Record<string, NoteDraft>) => Record<string, NoteDraft>) => { noteDraftsRef.current = change(noteDraftsRef.current); setNoteDrafts(noteDraftsRef.current); }, []);
  // How the history keeps its place once the changed messages are on the page.
  const pendingScroll = useRef<{ height: number; top: number } | "latest" | null>(null);
  const recoveryRef = useRef(recovery);
  const followingRef = useRef(following);
  // A chat that opened at an older message stays there.
  const [follow] = useState<RefObject<boolean>>(() => ({ get current() { return followingRef.current && !current.current.context; } }));
  useLayoutEffect(() => {
    current.current = { ...current.current, group: selectedGroup, scope, active, canWrite };
    messagesRef.current = messages;
    recoveryRef.current = recovery; followingRef.current = following;
  }, [selectedGroup, scope, active, canWrite, messages, recovery, following]);
  // Stable tenant + portal-user namespace survives session/grant revisions; scope fences live access.
  const storageKey = `wasalx:group-receipts:${recoveryScope}`;
  const initializedStorage = useRef<string | null>(null);
  const draft = selectedGroup ? drafts[selectedGroup] : undefined;
  const unresolved = recovery.some(item => item.group_id === selectedGroup);
  const typeable = Boolean(canWrite && group?.send_available && !unresolved && recoveryReady && !denied);
  const writable = typeable && !busy, ready = canWrite && !busy && !unresolved && recoveryReady && !denied;
  const relevant = (groupId: string, boundary: string, generation: number, groupGeneration?: number) => mounted.current && current.current.group === groupId
    && current.current.active && current.current.scope === boundary && authorization.current === generation
    && (groupGeneration === undefined || (groupEpoch.current.get(groupId) ?? 0) === groupGeneration) && !deniedGroups.current.has(groupId);
  const stopRecording = (discard: boolean, send = false) => {
    const active = recorder.current;
    if (active) { active.discard = discard; active.send = send; clearTimeout(active.timer); if (active.instance.state !== "inactive") active.instance.stop(); active.stream.getTracks().forEach(track => track.stop()); }
    setRecording(false);
  };
  const clearAccess = useCallback(() => {
    authorization.current++; messageSequence.current++; ticketSequence.current++; participantSequence.current++;
    setDenied(true); setGroup(null); setMessages([]); setNotes(null); setTickets([]); changeDrafts(() => ({})); changeNoteDrafts(() => ({})); setNoteModes({}); setConversation(null); setPeople(null); setDetailsOverlay(false);
    submittedSends.current.clear(); setParticipants([]); setMention(null); setAction(null); setNotice(null);
    const active = recorder.current;
    if (active) { active.discard = true; clearTimeout(active.timer); if (active.instance.state !== "inactive") active.instance.stop(); active.stream.getTracks().forEach(track => track.stop()); }
    setRecording(false); setError(t(deniedKey));
  }, [t, deniedKey, changeDrafts, changeNoteDrafts]);
  const clearGroupAccess = useCallback((groupId: string) => {
    groupEpoch.current.set(groupId, (groupEpoch.current.get(groupId) ?? 0) + 1);
    deniedGroups.current.add(groupId);
    const without = <T,>(values: Record<string, T>) => { const next = { ...values }; delete next[groupId]; return next; };
    changeDrafts(without); changeNoteDrafts(without); setNoteModes(without);
    for (const [token, value] of submittedSends.current) if (value.group_id === groupId) submittedSends.current.delete(token);
    if (current.current.group !== groupId) return;
    messageSequence.current++; ticketSequence.current++; participantSequence.current++;
    setDenied(true); setGroup(null); setMessages([]); setNotes(null); setTickets([]); setParticipants([]); setAction(null);
    setMention(null); setConversation(null); setPeople(null); setDetailsOverlay(false); setNotice(null);
    const active = recorder.current;
    if (active?.group === groupId) { active.discard = true; clearTimeout(active.timer); active.stream.getTracks().forEach(track => track.stop()); if (active.instance.state !== "inactive") active.instance.stop(); }
    setRecording(false); setError(t(deniedKey));
  }, [t, deniedKey, changeDrafts, changeNoteDrafts]);
  const request = useCallback(async <K extends keyof Contract>(operation: K, input: Contract[K]["input"], signal?: AbortSignal): Promise<Contract[K]["output"]> => {
    const boundary = scope, generation = authorization.current;
    const groupId = "group_id" in input && typeof input.group_id === "string" ? input.group_id : null;
    const groupGeneration = groupId ? groupEpoch.current.get(groupId) ?? 0 : 0;
    const currentAccess = () => !signal?.aborted && mounted.current && current.current.scope === boundary
      && authorization.current === generation && (!groupId || (groupEpoch.current.get(groupId) ?? 0) === groupGeneration);
    const stale = () => new DOMException("Stale workspace", "AbortError");
    const response = await fetch("/api/inbox", { method: "POST", cache: "no-store", signal,
      headers: { ...mutationHeaders, "content-type": "application/json" }, body: JSON.stringify({ operation, input }) });
    if (!currentAccess()) throw stale();
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { code?: string; effect?: string; terminal?: boolean; group_id?: string } | null;
      // A sibling denial may abort this body; it must not become a workspace-wide denial.
      if (!currentAccess()) throw stale();
      if (response.status === 401 || response.status === 403) {
        if (response.status === 403 && groupId && failure?.code === "GROUP_ACCESS_DENIED" && failure.group_id === groupId) clearGroupAccess(groupId);
        else clearAccess();
      }
      const noEffect = failure?.code === "GROUP_OPERATION_REJECTED" && failure.effect === "NONE" && failure.terminal === true;
      throw Object.assign(operatorLocalFailure(t(response.status === 409 ? "groups.conflict" : groupFailureKey(response.status, isOwner))), { status: response.status, noEffect });
    }
    const value = await response.json();
    if (!currentAccess()) throw stale();
    return value as Contract[K]["output"];
  }, [clearAccess, clearGroupAccess, isOwner, mutationHeaders, scope, t]);
  const updateDraft = (groupId: string, change: (value: Draft) => Draft) => changeDrafts(values => ({ ...values, [groupId]: change(values[groupId] ?? emptyDraft()) }));
  const persistRecovery = (items: Recovery[]) => {
    // No customer text, filenames, uploads, phone numbers or authentication material.
    if (items.length > 100) throw operatorLocalFailure(t("groups.recoveryLimit"));
    sessionStorage.setItem(storageKey, JSON.stringify(items));
    recoveryRef.current = items; setRecovery(items);
  };
  const removeRecovery = (token: string) => persistRecovery(recoveryRef.current.filter(item => item.operation_id !== token));
  useEffect(() => {
    mounted.current = true;
    const boundary = authorization;
    return () => { mounted.current = false; boundary.current++; const active = recorder.current;
      if (active) { active.discard = true; clearTimeout(active.timer); active.stream.getTracks().forEach(track => track.stop()); if (active.instance.state !== "inactive") active.instance.stop(); } };
  }, []);
  useEffect(() => {
    if (initializedStorage.current === storageKey) return;
    const timer = window.setTimeout(() => {
      initializedStorage.current = storageKey;
      try { const items = parseGroupRecovery(sessionStorage.getItem(storageKey)); recoveryRef.current = items; setRecovery(items); setRecoveryReady(true); }
      catch { setRecoveryReady(false); setError(t("groups.storageUnavailable")); }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [storageKey, t]);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (Object.values(draftsRef.current).some(value => value.text || value.quote || value.attachments.length || value.mentions.length) || Object.values(noteDraftsRef.current).some(value => value.text) || recoveryRef.current.length) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const loadTickets = useCallback(async (before?: string, signal?: AbortSignal) => {
    if (!selectedGroup) return;
    const boundary = scope, groupId = selectedGroup, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0, sequence = ++ticketSequence.current;
    const page = await request("GROUP_TICKETS", { group_id: groupId, state: "ALL", ...(before ? { before } : {}) }, signal);
    if (signal?.aborted || !relevant(groupId, boundary, generation, groupGeneration) || sequence !== ticketSequence.current) return;
    setTickets(values => before ? [...values, ...page.items.filter(item => !values.some(old => old.ticket_number === item.ticket_number))] : page.items);
    setTicketCursor(page.next_cursor);
  }, [request, scope, selectedGroup]);
  const markVisibleRead = async () => {
    const region = timeline.current, item = latest.current;
    if (!active || !canWrite || !current.current.canWrite || denied || loading || !group || contextMode || current.current.context
      || !readView || readView.groupId !== group.id || readView.sequence !== messageSequence.current
      || !followingRef.current || !region || !item || document.visibilityState !== "visible" || !region.getClientRects().length) return;
    const box = item.getBoundingClientRect(), bounds = region.getBoundingClientRect();
    if (box.bottom > bounds.bottom + 2 || box.bottom < bounds.top || bounds.top >= innerHeight || bounds.bottom <= 0) return;
    const messageId = item.dataset.messageId;
    if (!messageId || readPending.current || lastRead.current === `${group.id}:${messageId}`) return;
    const groupId = group.id, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
    if (!relevant(groupId, boundary, generation, groupGeneration)) return;
    const sequence = readView.sequence;
    readPending.current = true;
    try { await request("GROUP_READ", { group_id: groupId, message_id: messageId });
      if (relevant(groupId, boundary, generation, groupGeneration) && current.current.canWrite && !current.current.context && sequence === messageSequence.current) {
        lastRead.current = `${groupId}:${messageId}`; notifyConversationsChanged();
      }
    } catch { /* A read-marker failure never claims the messages were read. */ }
    finally { readPending.current = false; }
  };
  const loadMessages = useCallback(async (signal?: AbortSignal, before?: string, contextId?: string) => {
    if (!selectedGroup) return;
    const groupId = selectedGroup, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
    if (!relevant(groupId, boundary, generation, groupGeneration)) return;
    const previousSequence = messageSequence.current, sequence = ++messageSequence.current;
    // Historical intent fences read markers and refreshes before its response arrives.
    if (!before) { current.current.context = contextId ?? null; if (contextId) setContextMode(true); }
    const page = contextId ? await request("GROUP_CONTEXT", { group_id: groupId, message_id: contextId }, signal)
      : await request("GROUP_MESSAGES", { group_id: groupId, ...(before ? { before } : {}) }, signal);
    if (signal?.aborted || !relevant(groupId, boundary, generation, groupGeneration) || sequence !== messageSequence.current) return;
    if (contextId && !page.items.some(item => item.id === contextId)) throw operatorLocalFailure(t("inbox.sourceUnavailable"));
    const values = messagesRef.current, region = timeline.current;
    pendingScroll.current = before ? region && { height: region.scrollHeight, top: region.scrollTop }
      : !contextId && followingRef.current ? "latest" : null;
    if (before) setMessages(mergeById(values, page.items));
    else if (!followingRef.current && !contextId) {
      const known = byId(values), fresh = byId(page.items);
      page.items.filter(item => !known.has(item.id)).forEach(item => unreadSnapshot.current.add(item.id));
      setIncoming(unreadSnapshot.current.size);
      setMessages(values.map(old => fresh.get(old.id) ?? old));
    } else setMessages(page.items);
    // Behind new messages, a new note waits with them for the jump to the latest.
    if (page.notes) { const read = page.notes; setNotes(shown => before ? joinNotes(shown ?? [], read) : !shown || contextId || followingRef.current ? read : shown); }
    setOlder(page.next_cursor);
    if (!before) { setContextMode(Boolean(contextId)); setContextTarget(contextId ? { id: contextId, sequence } : null); }
    if (!contextId) setReadView(previous => !before || (previous?.groupId === groupId && previous.sequence === previousSequence)
      ? { groupId, sequence } : null);
    // Revoke actions only on authoritative updated rows, never on an absent history row.
    const invalid = page.items.filter(item => item.latest_mutation === "REVOKED" || !item.quote_allowed).map(item => item.id);
    changeDrafts(values => { const value = values[groupId]; return value?.quote && invalid.includes(value.quote.id)
      ? { ...values, [groupId]: { ...value, quote: null } } : values; });
    setAction(value => value && page.items.some(item => item.id === value.message.id && (item.latest_mutation === "REVOKED" || !item.ticket_creatable)) ? null : value);
    return page;
  }, [request, scope, selectedGroup, t, changeDrafts]);
  const run = async (work: () => Promise<unknown>) => {
    if (inFlight.current) return;
    const boundary = scope, generation = authorization.current;
    setBusy(true); setError(null);
    const task = work(); inFlight.current = task;
    try { await task; } catch (failure) { if (mounted.current && current.current.scope === boundary && authorization.current === generation
      && !(failure instanceof DOMException && failure.name === "AbortError")) setError(operatorFailureMessage(failure, t("groups.failed"))); }
    finally { inFlight.current = null; if (mounted.current) setBusy(false); }
  };
  useLayoutEffect(() => {
    const region = timeline.current, place = pendingScroll.current;
    if (!region || !place) return;
    pendingScroll.current = null;
    // A windowed list already kept its place.
    if (place !== "latest" && region.querySelector("[data-windowed]")) return;
    region.scrollTop = place === "latest" ? region.scrollHeight : place.top + region.scrollHeight - place.height;
  }, [messages, group?.id, loading]);
  const shownGroup = group?.id;
  useEffect(() => {
    // Loaded photos, a taller composer or a rotated phone must not hide the latest message.
    const region = timeline.current, list = region?.firstElementChild;
    if (!region || !list) return;
    const observer = new ResizeObserver(() => { if (followingRef.current && !current.current.context) region.scrollTop = region.scrollHeight; });
    observer.observe(region); observer.observe(list);
    return () => observer.disconnect();
  }, [shownGroup, loading]);
  useEffect(() => {
    recordingGeneration.current++;
    const capture = recorder.current;
    if (capture) { capture.discard = true; clearTimeout(capture.timer); capture.stream.getTracks().forEach(track => track.stop()); if (capture.instance.state !== "inactive") capture.instance.stop(); }
    const resetRecording = window.setTimeout(() => setRecording(false), 0);
    if (!active) return () => window.clearTimeout(resetRecording);
    loadFocus.current = document.activeElement;
    const controller = new AbortController();
    const groupId = selectedGroup, boundary = scope, generation = authorization.current, groupGeneration = groupId ? groupEpoch.current.get(groupId) ?? 0 : 0;
    const sequenceFence = messageSequence;
    const timer = window.setTimeout(() => {
      setGroup(null); setMessages([]); setNotes(null); setAction(null); setParticipants([]); setMention(null); setNotice(null); setNewFrom(null); setConversation(null); setPeople(null); setDetailsOverlay(false); setIncoming(0); setFollowing(true); followingRef.current = true; setContextMode(false); setContextTarget(null); unreadSnapshot.current.clear(); lastRead.current = "";
      if (!groupId) { setSettledGroupId(null); setLoading(false); return; }
      setLoading(true);
      void Promise.all([request("GROUP_SHOW", { group_id: groupId }, controller.signal), loadMessages(controller.signal, undefined, current.current.context ?? undefined)]).then(([value, page]) => {
        if (!controller.signal.aborted && relevant(groupId, boundary, generation, groupGeneration)) {
          setGroup(value); setDenied(false); setNewFrom(current.current.context ? null : firstUnread(page?.items ?? [], value.unread_count));
        }
      }).catch(failure => { if (!controller.signal.aborted && !isAbortError(failure)) setError(operatorFailureMessage(failure, t("groups.failed"))); })
        .finally(() => { if (!controller.signal.aborted) { setSettledGroupId(groupId); setLoading(false); } });
    }, 0);
    return () => { window.clearTimeout(resetRecording); window.clearTimeout(timer); controller.abort(); sequenceFence.current++; };
  }, [active, selectedGroup, selectedMessage, request, loadMessages, scope, t]);
  useEffect(() => {
    if (!active || loading || !group?.id || contextTarget) return;
    const frame = requestAnimationFrame(() => {
      // A slow load must not pull focus back from a control the operator moved to meanwhile.
      const current = document.activeElement;
      if (current && current !== document.body && current !== loadFocus.current) return;
      heading.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, loading, group?.id, contextTarget]);
  useEffect(() => {
    if (!active || loading || !group?.id || !contextTarget) return;
    const frame = requestAnimationFrame(() => {
      if (contextTarget.sequence !== messageSequence.current) return;
      const target = document.getElementById(`wx-group-message-${contextTarget.id}`);
      target?.focus({ preventScroll: true }); target?.scrollIntoView({ block: "center" });
    });
    return () => cancelAnimationFrame(frame);
  }, [active, loading, group?.id, contextTarget]);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setTickets([]);
      void loadTickets(undefined, controller.signal).catch(failure => { if (!controller.signal.aborted && !isAbortError(failure)) setError(operatorFailureMessage(failure, t("groups.failed"))); });
    }, 0);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [active, loadTickets, t]);
  useEffect(() => {
    if (!active || !participantOpen || !selectedGroup) return;
    const controller = new AbortController(), sequence = ++participantSequence.current;
    const boundary = scope, groupId = selectedGroup, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
    const timer = window.setTimeout(() => { void request("GROUP_PARTICIPANTS", { group_id: groupId, query: participantQuery }, controller.signal)
      .then(values => { if (!controller.signal.aborted && relevant(groupId, boundary, generation, groupGeneration) && sequence === participantSequence.current) { setParticipants(values); setParticipantsFor(participantQuery); } })
      .catch(failure => { if (!controller.signal.aborted && !isAbortError(failure)) { setParticipantsFor(participantQuery); setError(t("groups.participantsFailed")); } }); }, 250);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [active, participantOpen, participantQuery, request, scope, selectedGroup, t]);
  useVisibleRefresh(async signal => {
    try { await request("GROUP_CHECK", selectedGroup ? { group_id: selectedGroup } : {}, signal); }
    catch (failure) { if (!signal?.aborted && !isAbortError(failure) && ![401, 403].includes((failure as { status?: number }).status ?? 0)) setError(t("groups.stale")); }
  }, active);
  useVisibleRefresh(async signal => {
    try {
      if (selectedGroup) {
        const groupId = selectedGroup, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
        const value = await request("GROUP_SHOW", { group_id: groupId }, signal);
        if (!signal?.aborted && relevant(groupId, boundary, generation, groupGeneration)) setGroup(value);
      }
      if (!current.current.context) await loadMessages(signal);
      await loadTickets(undefined, signal);
    }
    catch (failure) { if (!signal?.aborted && !isAbortError(failure)) setError(t("groups.stale")); }
  }, active && Boolean(selectedGroup) && !busy && !denied);
  useEffect(() => {
    const frame = requestAnimationFrame(() => void markVisibleRead());
    return () => cancelAnimationFrame(frame);
  });

  const mutate = async (intent: Intent) => {
    const groupId = intent.input.group_id, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
    if (!canWrite || denied || !recoveryReady || recoveryRef.current.some(item => item.group_id === groupId)) return;
    const base = { group_id: groupId, operation_id: intent.input.request_token };
    const receipt: Recovery = intent.operation === "GROUP_SEND" ? { ...base, kind: "SEND" }
      : intent.operation === "GROUP_REACTION" ? { ...base, kind: "REACTION", target_message_id: intent.input.message_id }
      : intent.operation === "GROUP_CREATE_TICKET" ? { ...base, kind: "CREATE", message_id: intent.input.message_id }
      : { ...base, kind: "LINK", message_id: intent.input.message_id, target_ticket_number: intent.input.ticket_number };
    // Persist before dispatch; storage failure blocks the write rather than losing the retry fence.
    persistRecovery([...recoveryRef.current, receipt]); setPendingOperation(receipt.operation_id);
    if (intent.operation === "GROUP_SEND") submittedSends.current.set(receipt.operation_id, intent.input);
    let result: { accepted: true; ticket_number?: string };
    try {
      // Discriminated union is split here so each gateway call preserves its typed input.
      switch (intent.operation) {
        case "GROUP_SEND": result = await request(intent.operation, intent.input); break;
        case "GROUP_REACTION": result = await request(intent.operation, intent.input); break;
        case "GROUP_CREATE_TICKET": result = await request(intent.operation, intent.input); break;
        case "GROUP_LINK_TICKET": result = await request(intent.operation, intent.input); break;
      }
    } catch (failure) {
      // A native saga may be partial even when its last HTTP step failed with 4xx.
      // Only authoritative operation recovery may release this fence.
      if (failure instanceof DOMException && failure.name === "AbortError") throw failure;
      if ((failure as { noEffect?: boolean }).noEffect === true) { removeRecovery(receipt.operation_id); submittedSends.current.delete(receipt.operation_id); throw operatorLocalFailure(t("groups.failed")); }
      // The check beside the composer takes over from the dialog.
      setAction(null); throw operatorLocalFailure(t("groups.unknown"));
    } finally { setPendingOperation(value => value === receipt.operation_id ? null : value); }
    if (current.current.scope !== boundary || !mounted.current || authorization.current !== generation || (groupEpoch.current.get(groupId) ?? 0) !== groupGeneration) return;
    if (receipt.kind === "CREATE" || receipt.kind === "LINK") {
      const confirmation = await request("GROUP_TICKET_RECEIPT", { ...receipt, action: "LOOKUP" });
      setRecoveryStates(values => ({ ...values, [receipt.operation_id]: confirmation.state }));
      if (confirmation.state !== "COMPLETE") { setAction(null); setNotice(t(confirmation.state === "PARTIAL" ? "groups.partialLink" : "groups.pending")); return; }
    }
    removeRecovery(receipt.operation_id);
    if (intent.operation === "GROUP_SEND") changeDrafts(values => {
      const value = values[groupId];
      return value && groupDraftMatchesSend(value, intent.input) ? { ...values, [groupId]: emptyDraft() } : values;
    });
    submittedSends.current.delete(receipt.operation_id);
    notifyConversationsChanged();
    if (!relevant(groupId, boundary, generation, groupGeneration)) return;
    // Ticks on the message say the rest, so this line is for screen readers only.
    setNotice(receipt.kind === "SEND" || receipt.kind === "REACTION" ? t("groups.accepted")
      : result.ticket_number ? t(receipt.kind === "LINK" ? "groupChat.caseLinked" : "groups.ticketSaved", { number: result.ticket_number }) : t("groups.ticketLinkComplete"));
    setAction(null);
    if (receipt.kind === "SEND" && current.current.context === null) { setFollowing(true); followingRef.current = true; setIncoming(0); unreadSnapshot.current.clear(); }
    await loadMessages(undefined, undefined, current.current.context ?? undefined); await loadTickets();
  };
  const reconcile = async (receipt: Recovery, mode: "lookup" | "cancel" | "repair" = "lookup") => {
    const boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(receipt.group_id) ?? 0;
    if (mode !== "lookup" && (!canWrite || denied)) return;
    const result = "message_id" in receipt
      ? mode === "repair" ? await request("GROUP_REPAIR_TICKET_LINK", receipt)
        : await request("GROUP_TICKET_RECEIPT", { ...receipt, action: mode === "cancel" ? "CANCEL_IF_UNADMITTED" : "LOOKUP" })
      : await request("GROUP_RECEIPT", { ...receipt, action: mode === "cancel" ? "CANCEL_IF_UNADMITTED" : "LOOKUP" });
    if (!relevant(receipt.group_id, boundary, generation, groupGeneration)) return;
    setRecoveryStates(values => ({ ...values, [receipt.operation_id]: result.state }));
    if (result.state === "UNKNOWN" || result.state === "PARTIAL") { setNotice(t(result.state === "PARTIAL" ? "groups.partialLink" : "groups.pending")); return; }
    if ((result.state === "NOT_APPLIED" || result.state === "CANCELLED") && (!("terminal" in result) || result.terminal !== true)) { setNotice(t("groups.pending")); return; }
    removeRecovery(receipt.operation_id);
    const submitted = submittedSends.current.get(receipt.operation_id);
    if (result.state === "ADMITTED" && receipt.kind === "SEND" && submitted) changeDrafts(values => {
      const value = values[receipt.group_id]; return value && groupDraftMatchesSend(value, submitted) ? { ...values, [receipt.group_id]: emptyDraft() } : values;
    });
    submittedSends.current.delete(receipt.operation_id);
    setNotice(t(result.state === "ADMITTED" ? "groups.admitted" : result.state === "COMPLETE" ? "groups.ticketLinkComplete" : "groups.notApplied"));
    await loadMessages(undefined, undefined, current.current.context ?? undefined); await loadTickets();
  };
  const upload = async (files: File[], target: string) => {
    const activeGroup = group;
    if (!activeGroup || activeGroup.id !== target || !typeable) return;
    const boundary = scope, generation = authorization.current, value = draftsRef.current[target] ?? emptyDraft();
    const groupGeneration = groupEpoch.current.get(target) ?? 0;
    const currentUpload = () => mounted.current && current.current.scope === boundary && authorization.current === generation
      && !deniedGroups.current.has(target) && (groupEpoch.current.get(target) ?? 0) === groupGeneration;
    const caps = activeGroup.media_capabilities;
    if (value.attachments.length + files.length > caps.maximum_files || value.attachments.reduce((sum, file) => sum + file.size, 0) + files.reduce((sum, file) => sum + file.size, 0) > caps.maximum_total_bytes
      || files.some(file => !caps.accepted.some(rule => rule.mime_type === file.type && file.size <= rule.maximum_bytes))) throw operatorLocalFailure(t("groups.fileRejected"));
    // Proposed actor/group/cache-bound binary adapter; gateway owns staging grants and validation.
    updateDraft(target, old => ({ ...old, cache: value.cache }));
    const headers = { ...mutationHeaders }; delete headers["content-type"]; delete headers["Content-Type"];
    for (const file of files) {
      if (!currentUpload()) return;
      const body = new FormData(); body.set("group_id", target); body.set("upload_cache_id", value.cache); body.append("files", file, file.name);
      const response = await fetch("/api/inbox/group-upload", { method: "POST", headers, body });
      if (response.status === 401 || response.status === 403) {
        const failure = await response.json().catch(() => null) as { code?: string; group_id?: string } | null;
        if (!currentUpload()) return;
        if (response.status === 403 && failure?.code === "GROUP_ACCESS_DENIED" && failure.group_id === target) clearGroupAccess(target);
        else clearAccess();
      }
      if (!response.ok) throw operatorLocalFailure(t("groups.uploadFailed"));
      const result: { items: Upload[] } = await response.json();
      if (!currentUpload()) {
        // Scope loss forbids sending cleanup with replacement credentials; the actor-bound cache expires server-side.
        return;
      }
      // Commit each acknowledged file before the next request; later failures retain earlier staged files.
      updateDraft(target, old => ({ ...old, attachments: [...old.attachments, ...result.items] }));
    }
  };
  const startVoice = async () => {
    if (!selectedGroup || !group?.media_capabilities.voice_recording || !writable || recordStarting.current || recorder.current) return;
    const mime = typeof MediaRecorder === "undefined" ? undefined : ["audio/webm;codecs=opus", "audio/webm"].find(type => MediaRecorder.isTypeSupported(type));
    if (!mime || !navigator.mediaDevices?.getUserMedia) { setError(t("groups.voiceUnavailable")); return; }
    const groupId = selectedGroup, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0, captureGeneration = recordingGeneration.current;
    const media = group.media_capabilities, existing = draftsRef.current[groupId]?.attachments ?? [];
    const maxBytes = Math.min(media.accepted.find(rule => rule.mime_type === "audio/webm")?.maximum_bytes ?? 0,
      media.maximum_total_bytes - existing.reduce((sum, file) => sum + file.size, 0));
    if (maxBytes <= 0 || existing.length >= media.maximum_files) { setError(t("groups.fileRejected")); return; }
    recordStarting.current = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!relevant(groupId, boundary, generation, groupGeneration) || captureGeneration !== recordingGeneration.current) { stream.getTracks().forEach(track => track.stop()); return; }
      const instance = new MediaRecorder(stream, { mimeType: mime });
      const active: Recording = { instance, stream, discard: false, send: false, group: groupId, scope: boundary };
      recorder.current = active;
      const chunks: BlobPart[] = [];
      let bytes = 0;
      instance.ondataavailable = event => {
        bytes += event.data.size;
        if (bytes > maxBytes) { active.discard = true; chunks.length = 0; stopRecording(true); setError(t("groups.recordingTooLarge")); return; }
        if (!active.discard && event.data.size) chunks.push(event.data);
      };
      instance.onstop = () => {
        clearTimeout(active.timer); stream.getTracks().forEach(track => track.stop()); recorder.current = null; setRecording(false);
        if (!active.discard && relevant(groupId, boundary, generation, groupGeneration)) {
          const file = new File(chunks, "voice-message.webm", { type: "audio/webm" });
          // An action that is still running must not swallow the recording.
          void Promise.resolve(inFlight.current).catch(() => undefined).then(() => run(async () => {
            const before = draftsRef.current[groupId]?.attachments.length ?? 0;
            await upload([file], groupId);
            const value = draftsRef.current[groupId];
            if (active.send && value && value.attachments.length > before && relevant(groupId, boundary, generation, groupGeneration)) await mutate({ operation: "GROUP_SEND", input: sendInput(groupId, value) });
          }));
        }
        else chunks.length = 0;
      };
      instance.onerror = () => { active.discard = true; clearTimeout(active.timer); stream.getTracks().forEach(track => track.stop()); recorder.current = null; setRecording(false); setError(t("groups.voiceFailed")); };
      instance.start(1000); setRecording(true);
      // Bounded recording; main must align this with advertised native byte/duration limits.
      active.timer = setTimeout(() => { if (recorder.current === active) stopRecording(false); }, 60_000);
    } catch { setError(t("groups.voiceFailed")); }
    finally { recordStarting.current = false; }
  };
  const caseTitle = (message: Message) => (message.message_text?.trim().split("\n")[0] || group?.name || "").slice(0, 200);
  const createCase = (message: Message, title: string, team: string) => mutate({ operation: "GROUP_CREATE_TICKET", input: {
    group_id: group!.id, message_id: message.id, request_token: crypto.randomUUID(), title, target_group_id: team } });
  const openCase = (message: Message) => void run(async () => {
    const groupId = selectedGroup, boundary = scope, generation = authorization.current, groupGeneration = groupId ? groupEpoch.current.get(groupId) ?? 0 : 0;
    const values = await request("GROUP_TEAMS", {});
    if (!groupId || !relevant(groupId, boundary, generation, groupGeneration)) return;
    // One step when the team is certain; otherwise the dialog asks and nobody guesses.
    const team = values.length === 1 ? values[0] : values.find(item => item.id === conversation?.team_id);
    if (team) { await createCase(message, caseTitle(message), team.id); return; }
    setTeams(values); setAction({ message, mode: "create" });
  });
  const sendInput = (groupId: string, value: Draft): SendInput => ({ group_id: groupId, request_token: crypto.randomUUID(), message: value.text,
    mentions: value.mentions.map(item => item.id), upload_cache_id: value.cache, upload_store_ids: value.attachments.map(item => item.id),
    ...(value.quote ? { reply_to_message_id: value.quote.id } : {}) });
  // Only the person changes the mode. A lost connection or an older server never turns a note into a reply.
  const noteMode = Boolean(selectedGroup && noteModes[selectedGroup]), noteText = (selectedGroup && noteDrafts[selectedGroup]?.text) || "";
  const noteReady = canWrite && !busy && !denied;
  const changeMode = (mode: "reply" | "note") => { if (!group) return; setMention(null); setError(null); setNoteModes(values => ({ ...values, [group.id]: mode === "note" })); };
  const editNote = (text: string) => { if (group) changeNoteDrafts(values => ({ ...values, [group.id]: { text, token: crypto.randomUUID() } })); };
  const submitNote = () => {
    const groupId = group?.id, value = groupId ? noteDraftsRef.current[groupId] : undefined;
    if (!groupId || !noteMode || !noteReady || !value?.text.trim()) return;
    const boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0;
    setNotice(null); setSavingNote(true);
    void run(async () => {
      const { note } = await request("GROUP_NOTE", { group_id: groupId, request_token: value.token, text: value.text }).catch(failure => {
        const status = (failure as { status?: number }).status;
        throw isAbortError(failure) || (status && status < 500) ? failure : operatorLocalFailure(t("groupChat.noteUnconfirmed"));
      });
      changeNoteDrafts(values => values[groupId]?.token === value.token ? { ...values, [groupId]: { text: "", token: crypto.randomUUID() } } : values);
      if (!relevant(groupId, boundary, generation, groupGeneration)) return;
      setNotes(shown => joinNotes(shown ?? [], [note])); setNotice(t("groupChat.noteAdded"));
      setFollowing(true); followingRef.current = true; setIncoming(0); unreadSnapshot.current.clear();
      // The note is saved, so a failed refresh must not say otherwise.
      await loadMessages().catch(failure => { if (!isAbortError(failure)) throw operatorLocalFailure(t("groups.stale")); });
    }).finally(() => { if (mounted.current) setSavingNote(false); });
  };
  const submit = () => {
    if (noteMode || !group || !writable || !draft || recording || (!draft.text.trim() && !draft.attachments.length)) return;
    setMention(null);
    void run(() => mutate({ operation: "GROUP_SEND", input: sendInput(group.id, draft) }));
  };
  // Only a delivery that ended without reaching WhatsApp is offered again, as a new message.
  const retryFailed = (message: Message) => {
    if (!group || !writable || message.delivery_state !== "FAILED_TERMINAL" || !message.message_text) return;
    const input: SendInput = { group_id: group.id, request_token: crypto.randomUUID(), message: message.message_text, mentions: [], upload_cache_id: crypto.randomUUID(), upload_store_ids: [],
      ...(message.quoted_message ? { reply_to_message_id: message.quoted_message.id } : {}) };
    void run(() => mutate({ operation: "GROUP_SEND", input }));
  };
  const jumpLatest = () => {
    const unseen = new Set(unreadSnapshot.current);
    setFollowing(true); followingRef.current = true; setIncoming(0); unreadSnapshot.current.clear();
    void run(async () => {
      const page = await loadMessages();
      if (page && unseen.size) setNewFrom([...page.items].reverse().find(item => !item.from_me && unseen.has(item.id))?.id ?? null);
    });
  };
  const showMessage = (id: string) => { setDetailsOverlay(false); void run(() => loadMessages(undefined, undefined, id)); };
  // Optional helpers of the shared pieces. Their failures never clear the chat; the group checks above do that.
  const execute: WorkspaceExecutor = useCallback(async <T,>(operation: string, input: Record<string, unknown>, signal?: AbortSignal) => {
    const response = await fetch("/api/inbox", { method: "POST", cache: "no-store", signal,
      headers: { ...mutationHeaders, "content-type": "application/json" }, body: JSON.stringify({ operation, input }) });
    const value = await response.json().catch(() => null);
    if (!response.ok) throw Object.assign(new Error("Workspace request failed"), { status: response.status, code: (value as { code?: string } | null)?.code });
    return value as T;
  }, [mutationHeaders]);
  const saved = useSavedReplies(active && canWrite && shownGroup ? execute : null, conversation?.team_id ?? undefined);
  const groupName = group?.name ?? "";
  useEffect(() => {
    if (!active || !shownGroup) return;
    const controller = new AbortController();
    // The list row knows the number and team; the chat works without them.
    void execute<ConversationPage>("CONVERSATION_LIST", { view: "all", kind: "group", query: groupName.slice(0, 160) }, controller.signal)
      .then(page => { if (!controller.signal.aborted && current.current.group === shownGroup) setConversation(page.items?.find(item => item.kind === "group" && item.id === shownGroup) ?? null); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [active, shownGroup, groupName, execute]);
  const detailsShown = Boolean(group) && (wide ? detailsColumn : detailsOverlay);
  const mentioned = useMemo(() => messages.some(item => item.message_text && /@[0-9]/u.test(item.message_text)), [messages]);
  const peopleWanted = Boolean(active && shownGroup && people === null && (detailsShown || mentioned));
  useEffect(() => {
    if (!peopleWanted || !shownGroup) return;
    const controller = new AbortController();
    const boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(shownGroup) ?? 0;
    void request("GROUP_PARTICIPANTS", { group_id: shownGroup, query: "" }, controller.signal)
      .then(values => { if (!controller.signal.aborted && relevant(shownGroup, boundary, generation, groupGeneration)) setPeople(values); })
      .catch(failure => { if (!controller.signal.aborted && !isAbortError(failure)) setPeople("failed"); });
    return () => controller.abort();
  }, [peopleWanted, shownGroup, request, scope]);

  const editText = (text: string) => { if (!group) return;
    updateDraft(group.id, value => ({ ...value, text, mentions: value.mentions.filter(person => groupMentionAppears(text, person.mention_token)) })); };
  const typed = (text: string) => {
    editText(text);
    const at = mentionAtCaret(text, composer.current?.selectionStart ?? text.length);
    setMention(value => at ? { ...at, index: value?.query === at.query ? value.index : 0 } : null);
  };
  const insert = (text: string, from?: number) => {
    const value = (noteMode ? noteDraftsRef.current[group!.id]?.text : draftsRef.current[group!.id]?.text) ?? "", field = composer.current;
    const start = from ?? field?.selectionStart ?? value.length, end = field?.selectionEnd ?? value.length;
    const next = value.slice(0, start) + text + value.slice(Math.max(start, end));
    if (next.length > 4096) return null;
    (noteMode ? editNote : editText)(next);
    requestAnimationFrame(() => { composer.current?.focus(); composer.current?.setSelectionRange(start + text.length, start + text.length); });
    return next;
  };
  const startMention = () => {
    const value = draft?.text ?? "", start = composer.current?.selectionStart ?? value.length;
    const mark = start > 0 && !/\s/u.test(value[start - 1]!) ? " @" : "@";
    if (insert(mark) !== null) setMention({ start: start + mark.length - 1, query: "", index: 0 });
  };
  // While the server searches, the people who are already here are narrowed down, so Enter never picks an old result.
  const wanted = participantQuery.toLocaleLowerCase();
  const candidates = !mention ? [] : participantsFor === participantQuery ? participants
    : participants.filter(person => person.name.toLocaleLowerCase().includes(wanted) || (person.phone ?? "").includes(wanted));
  const candidateCount = candidates.length, candidateIndex = Math.min(mention?.index ?? 0, Math.max(0, candidateCount - 1));
  const usablePerson = (person: Participant) => mentionUsable(person, draft?.mentions ?? [], draft?.text.length ?? 0);
  const pickMention = (person: Participant) => {
    if (!group || !mention || !usablePerson(person)) return;
    if (insert(`@${person.mention_token} `, mention.start) === null) return;
    updateDraft(group.id, value => ({ ...value, mentions: [...value.mentions, person] }));
    setMention(null);
  };
  const mentionListId = "wx-group-mention-list";
  const mentionKeys = (event: KeyboardEvent) => {
    if (!mention || event.target !== composer.current || event.nativeEvent.isComposing) return;
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const person = candidates[candidateIndex];
    if (step && person) setMention({ ...mention, index: (candidateIndex + step + candidateCount) % candidateCount });
    else if (event.key === "Escape") setMention(null);
    else if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey && person) { if (usablePerson(person)) pickMention(person); else setMention(null); }
    else return;
    event.preventDefault(); event.stopPropagation();
  };
  useEffect(() => {
    const field = composer.current;
    if (!field) return;
    if (candidateCount) { field.setAttribute("aria-controls", mentionListId); field.setAttribute("aria-activedescendant", `${mentionListId}-${candidateIndex}`); }
    else { field.removeAttribute("aria-controls"); field.removeAttribute("aria-activedescendant"); }
  }, [candidateCount, candidateIndex]);
  const removeFile = (file: Upload) => { if (!group || !draft) return;
    const groupId = group.id, boundary = scope, generation = authorization.current, groupGeneration = groupEpoch.current.get(groupId) ?? 0, cache = draft.cache;
    void run(async () => {
      await request("GROUP_REMOVE_UPLOAD", { group_id: groupId, upload_cache_id: cache, upload_store_id: file.id });
      if (mounted.current && current.current.scope === boundary && authorization.current === generation && (groupEpoch.current.get(groupId) ?? 0) === groupGeneration)
        updateDraft(groupId, value => ({ ...value, attachments: value.attachments.filter(item => item.id !== file.id) }));
    });
  };
  const toggleDetails = () => { if (wide) setDetailsColumn(value => !value); else setDetailsOverlay(value => !value); };

  const root = useRef<HTMLElement>(null), immersive = Boolean(selectedGroup) && active;
  useEffect(() => {
    // iOS keeps the page height when its keyboard opens; the visible part is the viewport's.
    const element = root.current, viewport = window.visualViewport;
    if (!phone || !immersive || !element || !viewport) return;
    const fit = () => { element.style.setProperty("--wx-visual-block-size", `${viewport.height}px`); element.style.setProperty("--wx-visual-offset", `${viewport.offsetTop}px`); };
    fit(); viewport.addEventListener("resize", fit); viewport.addEventListener("scroll", fit);
    return () => { viewport.removeEventListener("resize", fit); viewport.removeEventListener("scroll", fit);
      element.style.removeProperty("--wx-visual-block-size"); element.style.removeProperty("--wx-visual-offset"); };
  }, [phone, immersive]);
  const button = "wx-button wx-button-secondary";
  // A change that is still on its way is not uncertain yet, so it asks for nothing.
  const activeRecovery = recovery.filter(item => item.group_id === selectedGroup && item.operation_id !== pendingOperation);
  const sending = pendingOperation !== null;
  const fieldDisabled = !group?.send_available || !recoveryReady || denied || activeRecovery.length > 0;
  const groupLoading = (loading && Boolean(selectedGroup) && group?.id !== selectedGroup) || Boolean(active && selectedGroup && group?.id !== selectedGroup && settledGroupId !== selectedGroup && !denied);
  // A saved draft comes back in a new field, whose caret stands at the start; tools add at the end instead.
  const composerOpen = Boolean(group && canWrite && !groupLoading);
  useEffect(() => { const field = composer.current; if (composerOpen && field && document.activeElement !== field) field.setSelectionRange(field.value.length, field.value.length); }, [composerOpen, shownGroup]);
  const reload = () => void run(async () => {
    const groupId = selectedGroup, boundary = scope, generation = authorization.current;
    const groupGeneration = groupId ? groupEpoch.current.get(groupId) ?? 0 : 0;
    await request("GROUP_CHECK", groupId ? { group_id: groupId } : {});
    const value = groupId ? await request("GROUP_SHOW", { group_id: groupId }) : null;
    if (!mounted.current || current.current.scope !== boundary || current.current.group !== groupId || authorization.current !== generation
      || (groupId && (groupEpoch.current.get(groupId) ?? 0) !== groupGeneration)) return;
    if (groupId) deniedGroups.current.delete(groupId);
    setDenied(false); setError(null); if (value) setGroup(value);
    if (groupId) { await loadMessages(undefined, undefined, current.current.context ?? undefined); await loadTickets(); }
  });
  const arrivals = useMemo(() => messages.map(item => ({ id: item.id, theirs: !item.from_me })).reverse(), [messages]);
  const headerMenu: MenuAction[] = group && onSetUpGroup ? [{ id: "setup", icon: "settings", label: t("groupChat.setUp"), onSelect: () => onSetUpGroup(group.id) }] : [];
  const feedback = error && !action ? <div className="wx-group-feedback" role="alert"><p>{error}</p>
    {activeRecovery.length ? null : <button type="button" className={button} disabled={busy} onClick={reload}>{t("groups.reload")}</button>}</div> : null;
  const quoteCase = draft?.quote ? tickets.find(item => item.links.some(link => link.message_id === draft.quote!.id))?.ticket_number ?? null : null;
  // The history keeps the same handlers, so writing a message does not draw every message again.
  const history = {
    accessDenied: (groupId?: string) => groupId ? clearGroupAccess(groupId) : clearAccess(),
    onQuote: (message: Message) => { if (!group) return; changeMode("reply"); updateDraft(group.id, value => ({ ...value, quote: message })); requestAnimationFrame(() => composer.current?.focus()); },
    onReact: (message: Message, emoji: string | null) => { if (group) void run(() => mutate({ operation: "GROUP_REACTION", input: { group_id: group.id, message_id: message.id,
      request_token: crypto.randomUUID(), ...(emoji ? { emoji } : { removed: true as const }) } })); },
    onOpenCase: openCase,
    onAddToCase: (message: Message) => { setError(null); setAction({ message, mode: "link" }); },
    onRetry: retryFailed,
    onCopy: (text: string) => { void navigator.clipboard?.writeText(text).then(() => setNotice(t("groupChat.copied"))).catch(() => undefined); },
    onShowMessage: showMessage,
    onShowCase: selectTicket,
  };
  const latestHistory = useRef(history);
  useLayoutEffect(() => { latestHistory.current = history; });
  const [onHistory] = useState<typeof history>(() => ({
    accessDenied: groupId => latestHistory.current.accessDenied(groupId),
    onQuote: message => latestHistory.current.onQuote(message),
    onReact: (message, emoji) => latestHistory.current.onReact(message, emoji),
    onOpenCase: message => latestHistory.current.onOpenCase(message),
    onAddToCase: message => latestHistory.current.onAddToCase(message),
    onRetry: message => latestHistory.current.onRetry(message),
    onCopy: text => latestHistory.current.onCopy(text),
    onShowMessage: id => latestHistory.current.onShowMessage(id),
    onShowCase: number => latestHistory.current.onShowCase(number),
  }));
  const savedValues = { customer: draft?.quote?.participant_name ?? "", agent: "", case: quoteCase ?? "" };
  const hasDraft = Boolean(draft?.text || draft?.attachments.length || mention);
  const incomingLabel = t(incoming === 1 ? "groups.newMessages.one" : "groups.newMessages", { count: formatNumber(incoming, locale) });
  return <section ref={root} className="wx-group" dir={direction} aria-label={t("groups.title")} data-phone-immersive={immersive ? "" : undefined}
    data-details={wide && detailsShown ? "" : undefined}>
    <div className="wx-group-conversation" aria-busy={groupLoading}>
      {groupLoading || !group ? <>
        {selectedGroup ? <div className="wx-group-bar"><button type="button" className={button} onClick={() => selectGroup(null)}>{t("groups.back")}</button></div> : null}
        {feedback}
        {groupLoading ? <p className="wx-group-state" role="status">{t("groups.loading")}</p>
          : <EmptyNote icon="chat" title={t(selectedGroup ? "groups.unavailable" : "groups.choose")} />}
      </> : <>
        <ConversationHeader name={group.name} group headingRef={heading} onBack={() => selectGroup(null)}
          status={conversation?.mine ? t("groupChat.answering") : conversation?.team ?? conversation?.connection_name ?? t("groups.whatsapp")}
          menu={headerMenu.length ? headerMenu : undefined} onDetails={toggleDetails} detailsOpen={detailsShown} />
        <div className="wx-group-stage">
          <ArrivalStatus messages={arrivals} />
          <p className="wx-visually-hidden" role="status">{incoming ? incomingLabel : null}</p>
          <ScrollRegion ref={timeline} className="wx-group-history" aria-label={t("groups.history")} onScroll={() => {
            const region = timeline.current; if (!region) return;
            const near = region.scrollHeight - region.scrollTop - region.clientHeight < 64;
            setFollowing(near); followingRef.current = near; if (near) void markVisibleRead();
          }}>
            <div className="wx-group-scroll">
              {older ? <button type="button" className={`${button} wx-group-older`} disabled={busy} onClick={() => void run(() => loadMessages(undefined, older))}>{t("groups.older")}</button> : null}
              {messages.length || notes?.length ? <GroupThread groupId={group.id} messages={messages} notes={notes ?? NO_NOTES} tickets={tickets} people={Array.isArray(people) ? people : NO_PEOPLE} newFrom={newFrom}
                highlighted={contextTarget?.id ?? null} follow={follow} latestRef={latest} canWrite={canWrite} ready={ready} writable={writable} reactions={group.reactions_available}
                active={active} headers={mutationHeaders} {...onHistory} /> : <EmptyNote icon="chat" title={t("groups.noMessages")} />}
            </div>
          </ScrollRegion>
          {incoming || contextMode || !following ? <button type="button" className="wx-group-latest" disabled={busy} onClick={jumpLatest}
            aria-label={incoming ? incomingLabel : t("groups.latest")} title={t("groups.latest")}>
            <MarketingIcon name="chevrondown" />{incoming ? <b aria-hidden="true">{formatNumber(incoming, locale)}</b> : null}</button> : null}
        </div>
        <div className="wx-group-foot" onKeyDownCapture={mentionKeys}>
          {feedback}
          {activeRecovery.map(item => <div className="wx-group-feedback" data-tone="warning" key={item.operation_id}>
            <p>{t(recoveryStates[item.operation_id] === "PARTIAL" ? "groups.partialLink" : "groups.unknown")}</p>
            <div className="wx-group-actions"><button type="button" className={button} disabled={busy} onClick={() => void run(() => reconcile(item))}>{t("groups.checkSubmission")}</button>
            {recoveryStates[item.operation_id] === "PARTIAL" ? <button type="button" className={button} disabled={busy || !canWrite || denied}
              onClick={() => void run(() => reconcile(item, "repair"))}>{t("groups.finishTicketLink")}</button>
              : <button type="button" className={button} disabled={busy || !canWrite || denied}
                onClick={() => void run(() => reconcile(item, "cancel"))}>{t(item.kind === "SEND" || item.kind === "REACTION" ? "groups.cancelIfUnadmitted" : "groups.cancelTicketIfUnadmitted")}</button>}</div>
          </div>)}
          <p role="status" className={notice === t("groups.accepted") || notice === t("groupChat.noteAdded") ? "wx-visually-hidden" : "wx-group-notice"}>{notice}</p>
          {canWrite && noteMode ? <Composer id="wx-group-message" mode="note" onModeChange={changeMode} inputRef={composer} label={t("inbox.note")} placeholder={t("conversation.notePlaceholder")}
            value={noteText} onChange={editNote} onSubmit={submitNote} maxLength={4096} busy={savingNote} disabled={denied} canSend={noteReady && Boolean(noteText.trim())}
            tools={<EmojiPicker disabled={denied} onPick={emoji => insert(emoji)} />} />
            : canWrite ? <Composer id="wx-group-message" mode="reply" onModeChange={notes ? changeMode : undefined} noteOpen={Boolean(notes) && !denied} inputRef={composer} label={t("groups.message")} placeholder={t("groupChat.placeholder")}
            value={draft?.text ?? ""} onChange={typed} onSubmit={submit} maxLength={4096} busy={sending} disabled={fieldDisabled}
            canSend={writable && !recording && Boolean(draft?.text.trim() || draft?.attachments.length)}
            blockedReason={group.send_available ? undefined : t("groups.sendUnavailable")}
            above={<>
              {mention ? <GroupMentionList id={mentionListId} people={candidates} loading={participantsFor !== participantQuery} index={candidateIndex} usable={usablePerson} onPick={pickMention} /> : null}
              <GroupComposerContext quote={draft?.quote ?? null} quoteCase={quoteCase} mentions={draft?.mentions ?? []} files={draft?.attachments ?? []} disabled={!writable}
                onDropQuote={() => { updateDraft(group.id, value => ({ ...value, quote: null })); composer.current?.focus(); }}
                onDropMention={person => updateDraft(group.id, value => ({ ...value, mentions: value.mentions.filter(item => item.id !== person.id) }))}
                onDropFile={removeFile} />
              {!hasDraft && !contextMode && messages[0] && !messages[0].from_me ? <SavedReplyChips replies={saved.replies} values={savedValues} disabled={fieldDisabled} onPick={text => insert(text)} /> : null}</>}
            attachTool={<GroupAttachButton accept={group.media_capabilities.accepted.map(rule => rule.mime_type)} disabled={!writable || recording} onFiles={files => void run(() => upload(files, group.id))} />}
            tools={<><EmojiPicker disabled={fieldDisabled} onPick={emoji => insert(emoji)} /><IconButton icon="at" label={t("groups.mention")} disabled={!writable || recording} onClick={startMention} /></>}
            quickTool={<SavedReplyPicker execute={execute} source={saved} disabled={fieldDisabled} values={savedValues} onPick={text => insert(text)} />}
            voiceTool={group.media_capabilities.voice_recording && canRecord() ? <IconButton icon="mic" label={t("groups.recordVoice")} disabled={!writable || recording} onClick={() => void startVoice()} /> : undefined}
            replacement={recording ? <GroupRecording onDiscard={() => stopRecording(true)} onSend={() => stopRecording(false, true)} /> : undefined} />
            : <p className="wx-group-meta">{t("groups.readOnly")}</p>}
        </div>
      </>}
    </div>
    {group && detailsShown ? <GroupDetails groupId={group.id} name={group.name} number={conversation?.connection_name ?? null} team={conversation?.team ?? null} about={group.details} people={people}
      peopleCount={group.participant_count ?? null} cases={tickets} moreCases={Boolean(ticketCursor)} busy={busy} overlay={!wide}
      onLoadCases={() => void run(() => loadTickets(ticketCursor ?? undefined))} onOpenCase={selectTicket} onOpenMessage={showMessage}
      canWrite={canWrite} execute={execute} recoveryScope={recoveryScope}
      onCaseChanged={() => { notifyConversationsChanged(); void loadTickets().catch(() => undefined); }}
      edit={onSetUpGroup ? { mutationHeaders, onSaved: saved => {
        const details = { owner: saved.owner?.name ?? null, tags: saved.tags, note: saved.note };
        setGroup(value => value?.id === group.id ? { ...value, details } : value);
        notifyConversationsChanged();
      } } : undefined}
      onSetUp={onSetUpGroup ? () => onSetUpGroup(group.id) : undefined} onClose={() => setDetailsOverlay(false)} /> : null}
    {action && group ? <Suspense fallback={null}><GroupCaseDialog key={`${action.message.id}:${action.mode}`} mode={action.mode} cases={tickets} moreCases={Boolean(ticketCursor)} teams={teams} initialTitle={caseTitle(action.message)}
      busy={busy} disabled={!ready || action.message.latest_mutation === "REVOKED"} error={error} onLoadCases={() => void run(() => loadTickets(ticketCursor ?? undefined))}
      onLink={number => void run(() => mutate({ operation: "GROUP_LINK_TICKET", input: { group_id: group.id, message_id: action.message.id, request_token: crypto.randomUUID(), ticket_number: number } }))}
      onNew={() => openCase(action.message)} onCreate={(title, team) => void run(() => createCase(action.message, title, team))} onClose={() => { setAction(null); setError(null); }} /></Suspense> : null}
  </section>;
}
