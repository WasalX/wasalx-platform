"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import type {
  InboxArticle,
  InboxArticleContent,
  InboxDetail,
  InboxPage,
  InboxReplyPreview,
  InboxSourceContext,
  InboxTicket,
  InboxUpload,
} from "../lib/inbox-contract";
import { canTakeCase, messageBodyLimit, NOBODY, parseInboxPending, statusOf } from "../lib/inbox-contract";
import type { ConversationPage } from "../lib/conversations-contract";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui";
import type { MessageKey } from "../lib/i18n/messages";
import { Composer } from "./conversation/Composer";
import { notifyConversationsChanged } from "./conversation/conversations-changed";
import { ConversationDetails } from "./conversation/ConversationDetails";
import { ConversationHeader } from "./conversation/ConversationHeader";
import { EmojiPicker } from "./conversation/EmojiPicker";
import {
  SavedReplyChips,
  SavedReplyPicker,
  SavedReplySuggestions,
  useSavedReplies,
} from "./conversation/SavedReplyPicker";
import { onDemand } from "./conversation/on-demand";
import { Thread, type PendingMessage } from "./conversation/Thread";
import {
  joinArticles,
  replyNotice,
  replyStep,
  shortDuration,
} from "./conversation/thread-model";
import { stageFile, type StagedFiles } from "./conversation/uploads";
import { useInboxDrafts } from "./conversation/use-inbox-drafts";
import { VoiceNote, voiceNoteType } from "./conversation/VoiceNote";
import { IconButton, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import {
  filesFitTicketPolicy,
  TicketAttachButton,
  TicketFileList,
} from "./TicketInbox";
import { useMediaQuery } from "./use-media-query";
import { useVisibleRefresh } from "./use-visible-refresh";
import styles from "./Inbox.module.css";

const TemplateReply = onDemand(
  async () => (await import("./conversation/TemplateReply")).TemplateReply,
  function TemplateReplyFailed() {
    const { t } = useI18n();
    return (
      <p className={styles.hint} role="alert">
        {t("inbox.failed")}
      </p>
    );
  },
);

type Intent = {
  operation: "REPLY" | "UPDATE";
  input: Record<string, unknown>;
  draftKey?: string;
};
type Loaded = { ticket: InboxDetail; items: InboxArticle[] };
type Attachment = InboxArticle["attachments"][number];
/** `refresh` marks a failed background read; the next good one removes it. */
type Problem = { text: string; refresh?: boolean };

const REFRESH_MS = 15_000;
const PREVIEW_DELAY_MS = 700;
/** A held Enter key must not count as the second press. */
const CONFIRM_DELAY_MS = 500;
/** The reply window is mentioned only when it is about to end. */
const WINDOW_NOTICE_MS = 3 * 3_600_000;
const SHA256 = /^[a-f0-9]{64}$/u;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;


// Owners are never told to ask the owner; a held case workspace (503) is unavailable, not missing access.
function inboxFailureKey(
  status: number | undefined,
  owner: boolean,
): MessageKey {
  if (status === 401 || status === 403) {
    return owner ? "inbox.accessDeniedOwner" : "inbox.accessDenied";
  }
  return status === 503 ? "inbox.serviceUnavailable" : "inbox.failed";
}

/**
 * The open private or email conversation. Keep it mounted while the person looks at
 * the list: it holds the unsent text and the check of an unconfirmed send.
 */
export function Inbox({
  mutationHeaders,
  targetTicketNumber,
  ticketId = null,
  ticketName = null,
  selectTicket,
  canWrite,
  scope,
  recoveryScope = scope,
  active = true,
  selectSource,
  isOwner = false,
  signingOut = false,
  onOpenTeamAccess,
}: {
  mutationHeaders: Record<string, string>;
  targetTicketNumber: string | null;
  /** Known when the conversation was opened from the list; a deep link has only the number. */
  ticketId?: string | null;
  /** From the list row, so the name stands there while the messages load. */
  ticketName?: string | null;
  selectSource?: (source: InboxSourceContext) => void;
  selectTicket: (number: string | null) => void;
  canWrite: boolean;
  scope: string;
  recoveryScope?: string;
  active?: boolean;
  isOwner?: boolean;
  signingOut?: boolean;
  onOpenTeamAccess?: () => void;
}) {
  const { t, locale } = useI18n();
  const deniedKey = inboxFailureKey(403, isOwner);
  const [resolved, setResolved] = useState<{
    number: string;
    id: string | null;
  } | null>(null);
  const [loadedDetail, setDetail] = useState<InboxDetail | null>(null);
  const [articles, setArticles] = useState<InboxArticle[]>([]);
  const [articleCursor, setArticleCursor] = useState<string | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [modes, setModes] = useState<Record<string, "reply" | "note">>({});
  const [opening, setOpening] = useState(false);
  const [settledDetailId, setSettledDetailId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Problem | null>(null);
  const [notice, setNotice] = useState<{
    text: string;
    quiet?: boolean;
  } | null>(null);
  const [unknown, setUnknown] = useState<Intent | null>(null);
  const [drafts, setDrafts] = useInboxDrafts(
    recoveryScope,
    unknown?.operation === "REPLY"
      ? {
          ticketId: String(unknown.input.ticket_id),
          draftKey: unknown.draftKey,
        }
      : null,
    signingOut,
  );
  const [outgoing, setOutgoing] = useState<
    (PendingMessage & { ticketId: string; draftKey: string }) | null
  >(null);
  const [recoveryNamespace, setRecoveryNamespace] = useState<string | null>(
    null,
  );
  const [staged, setStaged] = useState<Record<string, StagedFiles>>({});
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [fileError, setFileError] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const [denied, setDenied] = useState(false);
  const [replyPreview, setReplyPreview] = useState<{
    key: string;
    value: InboxReplyPreview;
  } | null>(null);
  const [confirmedKey, setConfirmedKey] = useState<string | null>(null);
  const [answeredId, setAnsweredId] = useState<string | null>(null);
  const [recordingFor, setRecordingFor] = useState<string | null>(null);
  const [dropping, setDropping] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const desktop = useMediaQuery("(min-width: 1200px)");
  const phone = useMediaQuery("(max-width: 760px)");
  const [columnOpen, setColumnOpen] = useState(true);
  const [overlayFor, setOverlayFor] = useState<string | null>(null);

  const root = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const pending = useRef(false);
  const uploading = useRef(false);
  const checking = useRef(false);
  const confirmArmed = useRef(false);
  const stagedRef = useRef(staged);
  const previewRequest = useRef<{
    key: string;
    promise: Promise<InboxReplyPreview>;
  } | null>(null);
  const access = useRef({ scope, generation: 0, denied: false });
  const pendingHeadingFocus = useRef<{
    ticketId: string;
    from: Element | null;
  } | null>(null);
  const selection = useRef<{ id?: string; number: string | null }>({
    number: null,
  });
  const shown = useRef<{ items: InboxArticle[]; cursor: string | null }>({
    items: [],
    cursor: null,
  });
  const detailFence = useRef(createLatestRequestFence());
  const sourceFence = useRef(0);
  const sourceMounted = useRef(false);

  useLayoutEffect(() => {
    stagedRef.current = staged;
    access.current.scope = scope;
    shown.current = { items: articles, cursor: articleCursor };
  }, [staged, scope, articles, articleCursor]);
  useLayoutEffect(() => {
    const fence = sourceFence;
    sourceMounted.current = true;
    fence.current++;
    return () => {
      sourceMounted.current = false;
      fence.current++;
    };
  }, [active, scope, targetTicketNumber]);

  const selectedNumber = targetTicketNumber?.replace(/^#/u, "") || null;
  const selectedId = selectedNumber
    ? (ticketId ??
      (resolved?.number === selectedNumber ? resolved.id : null) ??
      undefined)
    : undefined;
  const loading = Boolean(
    active &&
    selectedNumber &&
    !ticketId &&
    resolved?.number !== selectedNumber,
  );
  const detail = loadedDetail?.number === selectedNumber ? loadedDetail : null;
  const detailId = detail?.id;
  const conversationLoading =
    opening ||
    (loading && Boolean(selectedNumber) && !detail) ||
    Boolean(active && selectedId && !detail && settledDetailId !== selectedId);

  const viewerId = detail?.viewer_id ?? null;
  const owned = Boolean(detail && detail.owner_id !== NOBODY && detail.owner);
  const mine = Boolean(detail && viewerId && detail.owner_id === viewerId);
  const others = owned && Boolean(viewerId) && !mine;
  const canTake = Boolean(detail && canTakeCase(detail));
  const windowEnds =
    detail?.channel === "whatsapp" && detail.window_expires_at
      ? Date.parse(detail.window_expires_at)
      : null;
  const windowClosed = windowEnds !== null && windowEnds <= now;
  // A conversation of somebody else opens in Note; the person can still switch to Reply.
  const mode: "reply" | "note" =
    detail && !detail.can_reply && !windowClosed
      ? "note"
      : detail
        ? (modes[detail.id] ?? (others ? "note" : "reply"))
        : "reply";
  const internal = mode === "note";
  const draftKey = detail ? `${detail.id}:${mode}` : "";
  const draft = drafts[draftKey] ?? "";
  const bodyLimit = messageBodyLimit(detail?.channel ?? "other", internal);
  const currentFiles = staged[draftKey]?.files ?? [];
  const outgoingHere = outgoing?.ticketId === detailId ? outgoing : null;
  const sendingThis = outgoingHere?.draftKey === draftKey;
  const dirty =
    Object.values(drafts).some((value) => value.trim()) ||
    Object.values(staged).some((value) => value.files.length);
  const storageKey = `wasalx:inbox-operation:${recoveryScope}`;
  const recoveryReady = recoveryNamespace === storageKey;
  const locked = busy || Boolean(unknown) || !recoveryReady || denied;
  const canUpdate = Boolean(canWrite && detail?.can_update);

  const replyInput = (
    ticket: InboxDetail,
    body: string,
    note: boolean,
    files: StagedFiles | undefined,
  ) => ({
    ticket_id: ticket.id,
    expected_updated_at: ticket.updated_at,
    body,
    internal: note,
    ...(files?.files.length
      ? {
          form_id: files.cache,
          attachment_ids: files.files.map((file) => file.id),
        }
      : {}),
  });
  const previewInput = detail
    ? replyInput(detail, draft, internal, staged[draftKey])
    : null;
  const previewKey = JSON.stringify([scope, previewInput]);
  const currentPreview =
    replyPreview?.key === previewKey ? replyPreview.value : null;
  const previewNotice =
    detail && currentPreview && !internal
      ? replyNotice(currentPreview, detail)
      : null;

  const currentAccess = useCallback(
    (generation: number) =>
      access.current.scope === scope &&
      access.current.generation === generation &&
      !access.current.denied,
    [scope],
  );
  const clearContent = useCallback(() => {
    setDetail(null);
    setArticles([]);
    setArticleCursor(null);
  }, []);
  const clearPrivate = useCallback(() => {
    access.current.generation++;
    access.current.denied = true;
    detailFence.current.invalidate();
    previewRequest.current = null;
    setDenied(true);
    clearContent();
    setDrafts({});
    setStaged({});
    stagedRef.current = {};
    setReplyPreview(null);
    setOutgoing(null);
    setRecordingFor(null);
    setNotice(null);
    setUnknown((value) =>
      value
        ? {
            operation: value.operation,
            input: {
              ticket_id: value.input.ticket_id,
              operation_id: value.input.operation_id,
            },
          }
        : null,
    );
    setError({ text: t(deniedKey) });
  }, [t, deniedKey, clearContent, setDrafts]);

  const request = useCallback(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<T> => {
      const response = await fetch("/api/inbox", {
        method: "POST",
        cache: "no-store",
        headers: { ...mutationHeaders, "content-type": "application/json" },
        body: JSON.stringify({ operation, input }),
        signal,
      });
      if (response.status === 401 || response.status === 403) clearPrivate();
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          code?: unknown;
        } | null;
        throw Object.assign(
          operatorLocalFailure(
            t(
              response.status === 409
                ? "inbox.conflict"
                : inboxFailureKey(response.status, isOwner),
            ),
          ),
          { status: response.status, code: body?.code },
        );
      }
      return response.json() as Promise<T>;
    },
    [clearPrivate, mutationHeaders, t, isOwner],
  );
  const execute: WorkspaceExecutor = request;

  const saved = useSavedReplies(
    active && canUpdate ? execute : null,
    detail?.team_id,
  );

  useEffect(() => {
    selection.current = { id: selectedId, number: selectedNumber };
  }, [selectedId, selectedNumber]);

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [active]);

  // A deep link carries only the case number.
  const resolving = loading ? selectedNumber : null;
  useEffect(() => {
    if (!resolving) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void request<InboxPage<InboxTicket>>(
        "LIST",
        { ticket_number: resolving, limit: 1 },
        controller.signal,
      ).then(
        (page) => {
          if (controller.signal.aborted) return;
          const row = page.items.find((item) => item.number === resolving);
          setResolved({ number: resolving, id: row?.id ?? null });
        },
        (failure) => {
          if (controller.signal.aborted) return;
          setResolved({ number: resolving, id: null });
          if (!access.current.denied)
            setError({
              text: operatorFailureMessage(failure, t("inbox.failed")),
            });
        },
      );
    }, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [resolving, request, t]);

  const loadDetail = useCallback(
    async (id: string, signal?: AbortSignal): Promise<Loaded | null> => {
      if (selection.current.id !== id) return null;
      const execution = detailFence.current.begin();
      const [ticket, page] = await Promise.all([
        request<InboxDetail>("SHOW", { ticket_id: id }, signal),
        request<InboxPage<InboxArticle>>(
          "ARTICLES",
          { ticket_id: id, limit: 50 },
          signal,
        ),
      ]);
      if (
        signal?.aborted ||
        !detailFence.current.isCurrent(execution) ||
        selection.current.id !== id
      )
        return null;
      const joined = joinArticles(shown.current.items, page.items);
      const cursor = joined.kept ? shown.current.cursor : page.next_cursor;
      shown.current = { items: joined.items, cursor };
      setDetail(ticket);
      setArticles(joined.items);
      setArticleCursor(cursor);
      setNow(Date.now());
      return { ticket, items: page.items };
    },
    [request],
  );

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const fence = detailFence.current;
    const loadFocus = document.activeElement;
    const timer = window.setTimeout(() => {
      shown.current = { items: [], cursor: null };
      clearContent();
      setNotice(null);
      setRecordingFor(null);
      setConfirmedKey(null);
      setAnsweredId(null);
      if (!selectedId) {
        setSettledDetailId(null);
        setOpening(false);
        return;
      }
      pendingHeadingFocus.current = { ticketId: selectedId, from: loadFocus };
      setOpening(true);
      void loadDetail(selectedId, controller.signal)
        .then((loaded) => {
          if (loaded) setError((value) => (value?.refresh ? null : value));
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            pendingHeadingFocus.current = null;
            if (!access.current.denied) setError({ text: t("inbox.failed") });
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setSettledDetailId(selectedId);
            setOpening(false);
          }
        });
    }, 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      fence.invalidate();
      pendingHeadingFocus.current = null;
    };
  }, [active, selectedId, loadDetail, clearContent, t]);

  useLayoutEffect(() => {
    const waiting = pendingHeadingFocus.current;
    if (
      !active ||
      opening ||
      !waiting ||
      waiting.ticketId !== detailId ||
      !heading.current
    )
      return;
    pendingHeadingFocus.current = null;
    // Keep focus if the operator moved to another control during the load.
    const focused = document.activeElement;
    if (!focused || focused === document.body || focused === waiting.from)
      heading.current.focus({ preventScroll: true });
  }, [active, opening, detailId]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        const value = parseInboxPending(sessionStorage.getItem(storageKey));
        setUnknown(
          value
            ? {
                operation: value.kind,
                input: {
                  ticket_id: value.ticket_id,
                  operation_id: value.operation_id,
                },
              }
            : null,
        );
        setRecoveryNamespace(storageKey);
      } catch {
        setError({ text: t("ticketExtras.storageUnavailable") });
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [storageKey, t]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirty || unknown) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, unknown]);

  // Access is checked first; new messages follow while the page is visible, also
  // while the person is writing. Text and files are kept apart from the content.
  useVisibleRefresh(
    async (signal) => {
      try {
        await request("CHECK", {}, signal);
      } catch (failure) {
        if (!signal?.aborted) {
          clearContent();
          if (!access.current.denied)
            setError({
              text: t(inboxFailureKey(statusOf(failure), isOwner)),
              refresh: true,
            });
        }
        return;
      }
      if (
        access.current.denied ||
        pending.current ||
        unknown ||
        !selectedId ||
        opening
      )
        return;
      try {
        await loadDetail(selectedId, signal);
        if (!signal?.aborted)
          setError((value) => (value?.refresh ? null : value));
      } catch {
        // Revocation or backend loss clears cached content; it cannot stay apparently authorized.
        if (!signal?.aborted) {
          clearContent();
          if (!access.current.denied)
            setError({ text: t("inbox.failed"), refresh: true });
        }
      }
    },
    active,
    REFRESH_MS,
  );

  // The phone keyboard shrinks only the visual viewport; the reply field stays above it.
  const immersive = Boolean(selectedNumber);
  useEffect(() => {
    const viewport = window.visualViewport;
    const element = root.current;
    if (!phone || !immersive || !active || !viewport || !element) return;
    const fit = () => {
      element.style.setProperty(
        "--wx-visual-block-size",
        `${viewport.height}px`,
      );
      element.style.insetBlockStart = `${viewport.offsetTop}px`;
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      element.style.removeProperty("--wx-visual-block-size");
      element.style.removeProperty("inset-block-start");
    };
  }, [phone, immersive, active]);

  /** One check per exact reply; typing and sending share it. */
  const checkReply = useCallback(
    (key: string, input: ReturnType<typeof replyInput>) => {
      if (previewRequest.current?.key === key)
        return previewRequest.current.promise;
      const generation = access.current.generation;
      const promise = request<InboxReplyPreview>("PREVIEW", input).then(
        (value) => {
          if (
            !currentAccess(generation) ||
            value.ticket_updated_at !== input.expected_updated_at ||
            !SHA256.test(value.draft_sha256)
          )
            throw new Error("The reply check does not match this reply");
          setReplyPreview({ key, value });
          return value;
        },
      );
      previewRequest.current = { key, promise };
      promise.catch(() => {
        if (previewRequest.current?.promise === promise)
          previewRequest.current = null;
      });
      return promise;
    },
    [request, currentAccess],
  );
  const checkWaits =
    active &&
    canUpdate &&
    !internal &&
    !windowClosed &&
    !locked &&
    !currentPreview &&
    Boolean(draft.trim() || currentFiles.length);
  useEffect(() => {
    if (!checkWaits) return;
    const timer = window.setTimeout(() => {
      const [, input] = JSON.parse(previewKey) as [
        string,
        ReturnType<typeof replyInput>,
      ];
      // A failed early check stays quiet: sending checks again and reports it.
      void checkReply(previewKey, input).catch(() => undefined);
    }, PREVIEW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [checkWaits, previewKey, checkReply]);
  useEffect(() => {
    confirmArmed.current = false;
    if (!confirmedKey) return;
    const timer = window.setTimeout(() => {
      confirmArmed.current = true;
    }, CONFIRM_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [confirmedKey]);

  const finish = async (intent: Intent): Promise<Loaded | null> => {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      setUnknown(intent);
      setError({ text: t("ticketExtras.storageUnavailable") });
      return null;
    }
    if (intent.draftKey) {
      const key = intent.draftKey;
      setDrafts((values) =>
        values[key] === intent.input.body ? { ...values, [key]: "" } : values,
      );
      const value = stagedRef.current[key];
      if (
        value &&
        value.cache === intent.input.form_id &&
        JSON.stringify(value.files.map((file) => file.id)) ===
          JSON.stringify(intent.input.attachment_ids)
      ) {
        const next = { ...stagedRef.current };
        delete next[key];
        stagedRef.current = next;
        setStaged(next);
      }
    }
    setUnknown(null);
    setError(null);
    setNotice({
      text: t(
        intent.operation === "REPLY"
          ? "conversation.sent"
          : "conversation.saved",
      ),
      quiet: true,
    });
    notifyConversationsChanged();
    const id = String(intent.input.ticket_id);
    try {
      // After a page reload only the reference is known. The text that did arrive must
      // not wait in the field, where it could be sent a second time.
      if (intent.operation === "REPLY" && !intent.draftKey) {
        const { items } = await request<InboxPage<InboxArticle>>("ARTICLES", {
          ticket_id: id,
          limit: 50,
        });
        setDrafts((values) => {
          const next = { ...values };
          for (const kind of ["reply", "note"]) {
            const key = `${id}:${kind}`;
            if (
              next[key] &&
              items.some(
                (item) =>
                  item.sender === "Agent" &&
                  item.internal === (kind === "note") &&
                  item.body === next[key],
              )
            )
              next[key] = "";
          }
          return next;
        });
      }
      return selection.current.id === id ? await loadDetail(id) : null;
    } catch {
      setError({ text: t("inbox.savedRefreshFailed"), refresh: true });
      return null;
    } finally {
      setOutgoing(null);
    }
  };

  /** The server confirmed that nothing happened: the text comes back and the content is fresh. */
  const notStarted = async (intent: Intent, text: string) => {
    sessionStorage.removeItem(storageKey);
    setUnknown(null);
    setOutgoing(null);
    setError(null);
    const id = String(intent.input.ticket_id);
    try {
      if (selection.current.id === id) await loadDetail(id);
    } catch {
      setError({ text: t("inbox.failed"), refresh: true });
    }
    setNotice({ text });
  };

  const mutate = async (intent: Intent): Promise<Loaded | null> => {
    if (
      pending.current ||
      uploading.current ||
      unknown ||
      !recoveryReady ||
      !canWrite ||
      access.current.denied
    )
      return null;
    pending.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    const generation = access.current.generation;
    const reference = {
      ticket_id: intent.input.ticket_id,
      operation_id: intent.input.operation_id,
    };
    try {
      try {
        sessionStorage.setItem(
          storageKey,
          JSON.stringify({ ...reference, kind: intent.operation }),
        );
      } catch {
        setRecoveryNamespace(null);
        setError({ text: t("ticketExtras.storageUnavailable") });
        return null;
      }
      setUnknown({
        operation: intent.operation,
        draftKey: intent.draftKey,
        input: reference,
      });
      if (intent.draftKey)
        setOutgoing({
          ticketId: String(intent.input.ticket_id),
          draftKey: intent.draftKey,
          body: String(intent.input.body),
          internal: intent.input.internal === true,
          state: "sending",
        });
      try {
        const result = await request<{ state: string }>(
          intent.operation,
          intent.input,
        );
        if (!currentAccess(generation)) return null;
        if (result.state !== "APPLIED") {
          setUnknown(intent);
          setOutgoing((value) => value && { ...value, state: "unknown" });
          setError({ text: t("inbox.unknown") });
          return null;
        }
      } catch (failure) {
        if (access.current.scope === scope)
          setUnknown(
            currentAccess(generation)
              ? intent
              : {
                  operation: intent.operation,
                  draftKey: intent.draftKey,
                  input: reference,
                },
          );
        if (!currentAccess(generation)) return null;
        setOutgoing((value) => value && { ...value, state: "unknown" });
        // The version did not match. The receipt closes this operation, so nobody has to check it by hand.
        if (statusOf(failure) === 409) {
          try {
            const receipt = await request<{
              state: string;
              terminal?: boolean;
            }>("RECEIPT", { ...reference, action: "CANCEL_IF_UNADMITTED" });
            if (!currentAccess(generation)) return null;
            if (receipt.state === "APPLIED") return await finish(intent);
            if (receipt.state === "NOT_APPLIED" && receipt.terminal === true) {
              await notStarted(intent, t("conversation.changed"));
              return null;
            }
          } catch {
            if (!currentAccess(generation)) return null;
          }
        }
        // "Try again" would be the wrong advice while the first attempt may have arrived.
        setError({
          text:
            (statusOf(failure) ?? 500) >= 500
              ? t("inbox.unknown")
              : operatorFailureMessage(failure, t("inbox.unknown")),
        });
        return null;
      }
      return await finish(intent);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const reconcile = async (
    action: "LOOKUP" | "CANCEL_IF_UNADMITTED" = "LOOKUP",
  ) => {
    if (
      !unknown ||
      pending.current ||
      (action !== "LOOKUP" && (!canWrite || denied))
    )
      return;
    pending.current = true;
    setBusy(true);
    const generation = access.current.generation;
    try {
      const result = await request<{ state: string; terminal?: boolean }>(
        "RECEIPT",
        {
          ticket_id: unknown.input.ticket_id,
          operation_id: unknown.input.operation_id,
          action,
        },
      );
      if (!currentAccess(generation)) return;
      if (result.state === "NOT_APPLIED" && result.terminal === true)
        await notStarted(unknown, t("inbox.notApplied"));
      else if (result.state === "APPLIED") await finish(unknown);
      else setError({ text: t("inbox.unknown") });
    } catch {
      if (currentAccess(generation)) setError({ text: t("inbox.unknown") });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  // Controls are off while a change saves, which drops the keyboard focus on the page.
  const focusHeld = useRef<HTMLElement | null>(null);
  const holdFocus = () => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused !== document.body)
      focusHeld.current = focused;
  };
  useEffect(() => {
    const control = focusHeld.current;
    if (busy || !control) return;
    focusHeld.current = null;
    if (document.activeElement !== document.body) return;
    (control.isConnected && !control.matches(":disabled")
      ? control
      : heading.current
    )?.focus({ preventScroll: true });
  }, [busy]);
  const update = (
    ticket: InboxDetail,
    change: { owner_id?: string; state_id?: string; group_id?: string },
  ) => {
    holdFocus();
    return mutate({
      operation: "UPDATE",
      input: {
        ticket_id: ticket.id,
        operation_id: crypto.randomUUID(),
        expected_updated_at: ticket.updated_at,
        ...change,
      },
    });
  };
  const changeTeam = async (teamId: string) => {
    if (!detail || locked || teamId === detail.team_id) return;
    const ticket = detail;
    const generation = access.current.generation;
    holdFocus();
    setBusy(true);
    setNotice(null);
    let accepted = false;
    try {
      // The team must answer with its own people before the case moves there.
      const preview = await request<InboxDetail>("SHOW", {
        ticket_id: ticket.id,
        group_id: teamId,
      });
      accepted = preview.owner_team_id === teamId;
    } catch {
      /* Reported below; nothing was written. */
    } finally {
      setBusy(false);
    }
    if (!currentAccess(generation)) return;
    if (!accepted)
      setError({ text: t("conversation.teamUnavailable"), refresh: true });
    else await update(ticket, { owner_id: NOBODY, group_id: teamId });
  };
  const openState = detail?.states.find((state) => !state.closed);
  const closedState = detail?.states.find((state) => state.closed);
  const setClosed = (closed: boolean) => {
    const target = closed ? closedState : openState;
    if (detail && target) void update(detail, { state_id: target.id });
  };

  const send = async (thenClose = false) => {
    if (!detail || locked || checking.current || uploading.current) return;
    if (!canUpdate || (!internal && windowClosed)) return;
    const ticket = detail;
    const key = draftKey;
    const input = replyInput(ticket, draft, internal, stagedRef.current[key]);
    if (!draft.trim() && !input.attachment_ids?.length) return;
    const checkKey = JSON.stringify([scope, input]);
    if (!internal) {
      const generation = access.current.generation;
      checking.current = true;
      setBusy(true);
      setError(null);
      setNotice(null);
      let preview: InboxReplyPreview;
      try {
        preview =
          replyPreview?.key === checkKey
            ? replyPreview.value
            : await checkReply(checkKey, input);
      } catch (failure) {
        if (!currentAccess(generation)) return;
        if (statusOf(failure) === 409) {
          await loadDetail(ticket.id).catch(() => null);
          setNotice({ text: t("conversation.changed") });
        } else setError({ text: t("ticketExtras.previewFailed") });
        return;
      } finally {
        checking.current = false;
        setBusy(false);
      }
      if (!currentAccess(generation)) return;
      const step = replyStep(
        preview,
        ticket,
        checkKey,
        confirmArmed.current ? confirmedKey : null,
      );
      if (step !== "send") {
        if (step === "confirm") setConfirmedKey(checkKey);
        // The person already opened another conversation, so the notice there would be missed.
        if (selection.current.id !== ticket.id)
          setNotice({
            text: t("conversation.leftUnsent", {
              name: ticket.customer || t("inbox.customer"),
            }),
          });
        return;
      }
    }
    const wasNewest = shown.current.items[0]?.id;
    const loaded = await mutate({
      operation: "REPLY",
      draftKey: key,
      input: { ...input, operation_id: crypto.randomUUID() },
    });
    if (!loaded) return;
    setAnsweredId(ticket.id);
    if (selection.current.id === ticket.id) field.current?.focus();
    if (!thenClose || !closedState) return;
    const arrived = loaded.items.slice(
      0,
      Math.max(
        0,
        loaded.items.findIndex((item) => item.id === wasNewest),
      ),
    );
    // A message that came in meanwhile deserves an answer, not a closed case.
    if (arrived.some((item) => item.sender === "Customer"))
      setNotice({ text: t("conversation.stayedOpen") });
    else await update(loaded.ticket, { state_id: closedState.id });
  };
  // A voice note is sent after its upload, with the conversation as it is by then.
  const latestSend = useRef(send);
  useLayoutEffect(() => {
    latestSend.current = send;
  });

  const older = async () => {
    if (!detail || !articleCursor || loadingOlder) return;
    const id = detail.id;
    const before = articleCursor;
    const generation = access.current.generation;
    setLoadingOlder(true);
    try {
      const page = await request<InboxPage<InboxArticle>>("ARTICLES", {
        ticket_id: id,
        before,
        limit: 50,
      });
      if (
        selection.current.id !== id ||
        !currentAccess(generation) ||
        shown.current.cursor !== before
      )
        return;
      const known = new Set(shown.current.items.map((row) => row.id));
      const items = [
        ...shown.current.items,
        ...page.items.filter((item) => !known.has(item.id)),
      ];
      shown.current = { items, cursor: page.next_cursor };
      setArticles(items);
      setArticleCursor(page.next_cursor);
    } catch {
      if (currentAccess(generation) && selection.current.id === id)
        setError({ text: t("inbox.failed"), refresh: true });
    } finally {
      setLoadingOlder(false);
    }
  };

  const upload = async (files: File[]) => {
    if (!detail || !files.length || uploading.current || locked) return false;
    if (!canUpdate || (!internal && !detail.can_reply)) return false;
    const key = draftKey;
    if (
      !filesFitTicketPolicy(
        stagedRef.current[key]?.files ?? [],
        files,
        detail.upload_constraints,
      )
    ) {
      setFileError({ key, text: t("ticketExtras.filesRejected") });
      return false;
    }
    uploading.current = true;
    setUploadingKey(key);
    setFileError(null);
    const generation = access.current.generation;
    const base = stagedRef.current[key] ?? {
      cache: crypto.randomUUID(),
      files: [],
    };
    try {
      for (const file of files) {
        const items = await stageFile(
          mutationHeaders,
          detail.id,
          base.cache,
          file,
        );
        if (!currentAccess(generation)) return false;
        const latest = stagedRef.current[key] ?? base;
        const next = {
          ...stagedRef.current,
          [key]: { ...latest, files: [...latest.files, ...items] },
        };
        stagedRef.current = next;
        setStaged(next);
      }
      return true;
    } catch (failure) {
      if ([401, 403].includes(statusOf(failure) ?? 0)) clearPrivate();
      else if (currentAccess(generation))
        setFileError({ key, text: t("ticketExtras.attachmentFailed") });
      return false;
    } finally {
      uploading.current = false;
      setUploadingKey(null);
    }
  };
  const removeUpload = async (file: InboxUpload) => {
    const key = draftKey;
    const value = stagedRef.current[key];
    if (!detail || !value || locked || uploading.current || pending.current)
      return;
    uploading.current = true;
    setUploadingKey(key);
    setFileError(null);
    const generation = access.current.generation;
    try {
      await request("REMOVE_UPLOAD", {
        ticket_id: detail.id,
        upload_cache_id: value.cache,
        upload_store_id: file.id,
      });
      const current = stagedRef.current[key];
      if (!currentAccess(generation) || current?.cache !== value.cache) return;
      const next = {
        ...stagedRef.current,
        [key]: {
          ...current,
          files: current.files.filter((item) => item.id !== file.id),
        },
      };
      stagedRef.current = next;
      setStaged(next);
    } catch {
      if (currentAccess(generation))
        setFileError({ key, text: t("ticketExtras.attachmentFailed") });
    } finally {
      uploading.current = false;
      setUploadingKey(null);
    }
  };

  const openSource = async (article: InboxArticle) => {
    if (!detail || !selectSource || busy || !active) return;
    const id = detail.id;
    const sequence = ++sourceFence.current;
    const generation = access.current.generation;
    const current = () =>
      sourceMounted.current &&
      sequence === sourceFence.current &&
      currentAccess(generation);
    setBusy(true);
    setError(null);
    try {
      const source = await request<InboxSourceContext>("SOURCE_CONTEXT", {
        ticket_id: id,
        article_id: article.id,
      });
      if (!current() || selection.current.id !== id) return;
      if (!UUID.test(source.group_id) || !UUID.test(source.message_id))
        throw new Error("Invalid source");
      selectSource(source);
    } catch {
      if (current())
        setError({ text: t("inbox.sourceUnavailable"), refresh: true });
    } finally {
      if (sourceMounted.current) setBusy(false);
    }
  };
  const readAttachment = async (
    article: InboxArticle,
    file: Attachment,
    signal?: AbortSignal,
  ) => {
    const response = await fetch("/api/inbox/attachment", {
      method: "POST",
      headers: mutationHeaders,
      body: JSON.stringify({
        ticket_id: detail?.id,
        article_id: article.id,
        attachment_id: file.id,
      }),
      signal,
    });
    if ([401, 403].includes(response.status)) clearPrivate();
    if (!response.ok) throw operatorLocalFailure(t("inbox.downloadFailed"));
    return response.blob();
  };
  const download = async (article: InboxArticle, file: Attachment) => {
    try {
      const url = URL.createObjectURL(await readAttachment(article, file));
      const link = document.createElement("a");
      link.href = url;
      link.download = file.filename;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch {
      if (!access.current.denied)
        setError({ text: t("inbox.downloadFailed"), refresh: true });
    }
  };
  const reload = async () => {
    setError(null);
    setNotice(null);
    try {
      await request("CHECK", {});
      access.current.denied = false;
      setDenied(false);
      if (selection.current.id) await loadDetail(selection.current.id);
      else setResolved(null);
    } catch (failure) {
      if (!access.current.denied)
        setError({ text: t(inboxFailureKey(statusOf(failure), isOwner)) });
    }
  };
  const nextConversation = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const page = await request<ConversationPage>("CONVERSATION_LIST", {
        view: "waiting",
        limit: 20,
      });
      const next = page.items
        .filter(
          (item) =>
            item.kind !== "group" &&
            item.ticket_number &&
            item.ticket_number !== selectedNumber,
        )
        // The list starts with the longest wait; an older add-on starts with the last message.
        .sort((a, b) =>
          (a.waiting_since ?? a.last_at).localeCompare(
            b.waiting_since ?? b.last_at,
          ),
        )[0];
      selectTicket(next?.ticket_number ?? null);
    } catch {
      // The list is always there to choose from.
      if (!access.current.denied) selectTicket(null);
    } finally {
      setBusy(false);
    }
  };
  const readFull = useCallback(
    (input: Record<string, unknown>, signal: AbortSignal) =>
      request<InboxArticleContent>("ARTICLE_CONTENT", input, signal),
    [request],
  );

  const write = (value: string) => {
    if (!draftKey || busy || unknown) return;
    setNotice(null);
    setDrafts((current) => ({
      ...current,
      [draftKey]: value.slice(0, bodyLimit),
    }));
  };
  const insert = (text: string) => {
    const element = field.current;
    const at = element?.selectionStart ?? draft.length;
    const until = element?.selectionEnd ?? at;
    write(draft.slice(0, at) + text + draft.slice(until));
    window.requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(at + text.length, at + text.length);
    });
  };
  const putText = (text: string) => {
    write(!draft || /\s$/u.test(draft) ? draft + text : `${draft} ${text}`);
    window.requestAnimationFrame(() => field.current?.focus());
  };
  const changeMode = (next: "reply" | "note") => {
    if (!detail || busy || unknown) return;
    setModes((current) => ({ ...current, [detail.id]: next }));
    setConfirmedKey(null);
    window.requestAnimationFrame(() => field.current?.focus());
  };
  const retry = (article: InboxArticle) => {
    if (!detail || locked) return;
    const key = `${detail.id}:reply`;
    setModes((current) => ({ ...current, [detail.id]: "reply" }));
    setDrafts((current) => ({
      ...current,
      [key]: current[key]?.trim()
        ? current[key]
        : article.body.slice(0, messageBodyLimit(detail.channel, false)),
    }));
    window.requestAnimationFrame(() => field.current?.focus());
  };

  // The history keeps the same handlers, so writing a reply does not draw every message again.
  const history = {
    download,
    nextConversation,
    older,
    openSource,
    readAttachment,
    reopen: () => setClosed(false),
    retry,
    selectTicket,
  };
  const latestHistory = useRef(history);
  useLayoutEffect(() => {
    latestHistory.current = history;
  });
  const [onHistory] = useState(() => ({
    download: (article: InboxArticle, file: Attachment) =>
      void latestHistory.current.download(article, file),
    next: () => void latestHistory.current.nextConversation(),
    older: () => void latestHistory.current.older(),
    openCase: (number: string) => latestHistory.current.selectTicket(number),
    openSource: (article: InboxArticle) =>
      void latestHistory.current.openSource(article),
    readAttachment: (
      article: InboxArticle,
      file: Attachment,
      signal?: AbortSignal,
    ) => latestHistory.current.readAttachment(article, file, signal),
    reopen: () => latestHistory.current.reopen(),
    retry: (article: InboxArticle) => latestHistory.current.retry(article),
  }));
  const closed = detail?.closed === true;
  const canReopen = canUpdate && Boolean(openState);
  const closedCard = useMemo(
    () =>
      closed ? (
        <div className={styles.done} role="status">
          <span aria-hidden="true">
            <MarketingIcon name="check" />
          </span>
          <b>{t("conversation.caseClosed")}</b>
          <div>
            {canReopen ? (
              <Button disabled={locked} onClick={onHistory.reopen}>
                {t("conversation.reopen")}
              </Button>
            ) : null}
            <Button disabled={busy} onClick={onHistory.next} variant="primary">
              {t("conversation.next")}
            </Button>
          </div>
        </div>
      ) : undefined,
    [busy, canReopen, closed, locked, onHistory, t],
  );

  const refreshFailed = () =>
    setError({ text: t("inbox.savedRefreshFailed"), refresh: true });

  const detailsOpen =
    Boolean(detail) &&
    (desktop ? columnOpen : overlayFor !== null && overlayFor === detailId);
  const closeDetails = () => {
    if (desktop) setColumnOpen(false);
    else setOverlayFor(null);
    window.requestAnimationFrame(() => heading.current?.focus());
  };
  const toggleDetails = () => {
    if (detailsOpen) closeDetails();
    else if (desktop) setColumnOpen(true);
    else setOverlayFor(detailId ?? null);
  };

  const takesFiles = (types: readonly string[]) => types.includes("Files");
  const onDrop = (event: DragEvent) => {
    if (!takesFiles(event.dataTransfer.types)) return;
    event.preventDefault();
    setDropping(false);
    void upload(Array.from(event.dataTransfer.files));
  };
  const onPaste = (event: ClipboardEvent) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    event.preventDefault();
    void upload(files);
  };

  const name = detail?.customer || t("inbox.customer");
  const voiceType =
    detail && !internal && detail.channel === "whatsapp" && detail.can_reply
      ? voiceNoteType(detail.upload_constraints)
      : null;
  const hasContent = Boolean(draft.trim() || currentFiles.length);
  const blockedText =
    previewNotice === "handover" && !currentPreview?.can_send
      ? t("conversation.notice.handover")
      : previewNotice === "blocked"
        ? t("conversation.notice.blocked")
        : null;
  const noticeText =
    blockedText || !currentPreview || !previewNotice
      ? null
      : previewNotice === "handover"
        ? t("conversation.notice.handoverConfirm")
        : t("conversation.notice.routing", {
            team: currentPreview.team,
            channel: t(`ticketExtras.channel.${currentPreview.channel}`),
          });

  const status = !detail ? null : detail.closed ? (
    t("conversation.closed")
  ) : detail.waiting_since ? (
    <b className={styles.waiting}>
      {t("conversation.waiting", {
        duration: shortDuration(now - Date.parse(detail.waiting_since), locale),
      })}
    </b>
  ) : mine ? (
    t("conversation.mine")
  ) : detail.bot && !detail.can_reply ? (
    t("conversation.botAnswering")
  ) : owned ? (
    t("conversation.with", { name: detail.owner ?? "" })
  ) : (
    t("conversation.nobody")
  );
  const assignLabel = t(
    others || (detail?.bot && !detail.can_reply)
      ? "conversation.takeOver"
      : canTake
        ? "conversation.assignToMe"
        : "conversation.assign",
  );
  const closeButton = (
    <Button disabled={locked || !closedState} onClick={() => setClosed(true)}>
      <MarketingIcon name="check" />
      {t("conversation.closeCase")}
    </Button>
  );
  const headerActions =
    !detail || !canUpdate || detail.closed ? null : mine ? (
      <span className={styles.wideOnly}>{closeButton}</span>
    ) : canTake || !owned ? (
      <Button
        disabled={locked}
        onClick={() => {
          if (viewerId && canTake) void update(detail, { owner_id: viewerId });
          // An older add-on does not say who is signed in, and some staff cannot own
          // this team's cases; the person picks the owner.
          else if (!detailsOpen) toggleDetails();
        }}
      >
        {assignLabel}
      </Button>
    ) : null;
  const values = {
    customer: detail?.customer ?? "",
    agent: detail?.owners.find((item) => item.id === viewerId)?.name ?? "",
    case: `#${detail?.number}`,
  };
  const timeLeft =
    windowEnds !== null &&
    !windowClosed &&
    !detail?.closed &&
    windowEnds - now <= WINDOW_NOTICE_MS
      ? shortDuration(windowEnds - now, locale)
      : null;
  const above = detail ? (
    <>
      {!internal && !locked ? (
        <SavedReplySuggestions
          inputRef={field}
          onChange={write}
          replies={saved.replies}
          value={draft}
          values={values}
        />
      ) : null}
      {noticeText ? (
        <p className={styles.sendNotice} data-send-notice role="status">
          <MarketingIcon name="alert" />
          {noticeText}
        </p>
      ) : null}
      {internal && !detail.can_reply && !windowClosed ? (
        <p className={styles.hint}>
          {t(
            detail.bot || others
              ? "conversation.takeOverToReply"
              : "inbox.replyUnavailable",
          )}
        </p>
      ) : null}
      <TicketFileList
        disabled={locked || Boolean(uploadingKey)}
        error={fileError?.key === draftKey ? fileError.text : null}
        files={sendingThis ? [] : currentFiles}
        onRemove={(file) => void removeUpload(file)}
        pending={uploadingKey === draftKey}
      />
      <div className={styles.chips}>
        {timeLeft ? (
          <Tag filled hue="amber" icon="clock">
            {t("conversation.timeLeft", { duration: timeLeft })}
          </Tag>
        ) : null}
        {mine && canUpdate ? (
          <span className={styles.phoneOnly}>{closeButton}</span>
        ) : null}
        {answeredId === detail.id && !detail.waiting_since && !hasContent ? (
          <Button disabled={busy} onClick={() => void nextConversation()}>
            {t("conversation.next")}
          </Button>
        ) : null}
        {!internal && !hasContent && detail.waiting_since ? (
          <SavedReplyChips
            disabled={locked}
            onPick={putText}
            replies={saved.replies}
            values={values}
          />
        ) : null}
      </div>
    </>
  ) : null;

  const composer = !detail || !canUpdate ? null : detail.closed &&
    !hasContent &&
    !modes[detail.id] &&
    !outgoingHere ? null : !internal && windowClosed ? (
    <div className={styles.template}>
      <Suspense
        fallback={<p className={styles.hint}>{t("conversation.loading")}</p>}
      >
        <TemplateReply
          canWrite={canUpdate && !locked}
          execute={execute}
          onSent={() => {
            setNotice({ text: t("conversation.sent"), quiet: true });
            notifyConversationsChanged();
            void loadDetail(detail.id).catch(refreshFailed);
          }}
          recoveryScope={recoveryScope}
          ticketId={detail.id}
        />
      </Suspense>
      <Button onClick={() => changeMode("note")}>
        {t("conversation.writeNote")}
      </Button>
    </div>
  ) : (
    <Composer
      above={above}
      blockedReason={blockedText ?? undefined}
      busy={busy}
      canSend={
        !locked &&
        !uploadingKey &&
        hasContent &&
        !sendingThis &&
        !blockedText &&
        (internal || detail.can_reply)
      }
      disabled={(Boolean(unknown) && !busy) || !recoveryReady || denied}
      id="inbox-message"
      inputRef={field}
      label={t(internal ? "inbox.note" : "inbox.reply")}
      maxLength={bodyLimit}
      mode={mode}
      onChange={write}
      onModeChange={changeMode}
      onSubmit={() => void send()}
      placeholder={
        internal
          ? t("conversation.notePlaceholder")
          : t("conversation.replyTo", { name })
      }
      replacement={
        recordingFor === detail.id && voiceType ? (
          <VoiceNote
            onCancel={() => setRecordingFor(null)}
            onSend={(file) => {
              setRecordingFor(null);
              void upload([file]).then((ready) => {
                if (ready) void latestSend.current();
              });
            }}
            onUnavailable={() => {
              setRecordingFor(null);
              setNotice({ text: t("conversation.voiceUnavailable") });
            }}
            type={voiceType}
          />
        ) : undefined
      }
      replyDisabled={!detail.can_reply && !windowClosed}
      sendMenu={
        !internal && closedState && !detail.closed
          ? [
              {
                id: "send-and-close",
                icon: "check",
                shortcut: "mod+enter",
                label: t("conversation.sendAndClose", {
                  number: detail.number,
                }),
                onSelect: () => void send(true),
              },
            ]
          : undefined
      }
      quickTool={
        internal ? undefined : (
          <SavedReplyPicker
            disabled={locked}
            execute={execute}
            onPick={putText}
            source={saved}
            teamId={detail.team_id}
            values={values}
          />
        )
      }
      attachTool={
        <TicketAttachButton
          disabled={locked || Boolean(uploadingKey)}
          id="inbox-files"
          limits={detail.upload_constraints}
          onSelect={(files) => void upload(files)}
        />
      }
      tools={<EmojiPicker disabled={locked} onPick={insert} />}
      value={sendingThis ? "" : draft}
      voiceTool={
        voiceType ? (
          <IconButton
            disabled={locked || Boolean(uploadingKey)}
            icon="mic"
            label={t("conversation.recordVoice")}
            onClick={() => {
              setNotice(null);
              setRecordingFor(detail.id);
            }}
          />
        ) : undefined
      }
    />
  );

  return (
    <section
      aria-label={t("inbox.title")}
      className={styles.workspace}
      data-phone-immersive={immersive || undefined}
      data-unsaved={dirty || Boolean(unknown) || undefined}
      ref={root}
    >
      <div
        aria-busy={conversationLoading}
        className={styles.conversation}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setDropping(false);
        }}
        onDragOver={(event) => {
          if (!canUpdate || !takesFiles(event.dataTransfer.types)) return;
          event.preventDefault();
          setDropping(true);
        }}
        onDrop={onDrop}
      >
        {selectedNumber ? (
          <ConversationHeader
            actions={headerActions}
            detailsOpen={detail ? detailsOpen : undefined}
            headingRef={heading}
            menu={
              !detail || !canUpdate
                ? undefined
                : detail.closed
                  ? [
                      {
                        id: "note",
                        icon: "lock",
                        label: t("conversation.writeNote"),
                        disabled: locked,
                        onSelect: () => changeMode("note"),
                      },
                    ]
                  : !mine && !phone && closedState
                    ? [
                        {
                          id: "close",
                          icon: "check",
                          label: t("conversation.closeCase"),
                          disabled: locked,
                          onSelect: () => setClosed(true),
                        },
                      ]
                    : undefined
            }
            name={detail ? name : ticketName || `#${selectedNumber}`}
            onBack={() => selectTicket(null)}
            onDetails={detail ? toggleDetails : undefined}
            status={
              detail ? (
                <>
                  {status} · <bdi>#{detail.number}</bdi>
                </>
              ) : undefined
            }
          />
        ) : null}
        {detail && !canUpdate && !conversationLoading ? (
          <p className={styles.readOnly}>
            <MarketingIcon name="lock" />
            {t("inbox.readOnly", {
              owner: t("tenant.role.tenant_owner"),
              admin: t("tenant.role.tenant_admin"),
              access: t("teamsAdmin.change"),
              teams: t("shell.settings.teams"),
            })}
          </p>
        ) : null}
        {error || unknown ? (
          // While the send is on its way its message says so; the check appears only when it is in doubt.
          busy && unknown && !error ? null : (
            <div
              className={styles.alert}
              role="alert"
              data-unconfirmed={Boolean(unknown) || undefined}
            >
              <p>{error?.text || t("inbox.unknown")}</p>
              {unknown ? (
                <>
                  <Button disabled={busy} onClick={() => void reconcile()}>
                    {t("inbox.checkSubmission")}
                  </Button>
                  <Button
                    disabled={busy || !canWrite || denied}
                    onClick={() => void reconcile("CANCEL_IF_UNADMITTED")}
                  >
                    {t("ticketExtras.cancelUnstarted")}
                  </Button>
                </>
              ) : (
                <>
                  <Button disabled={busy} onClick={() => void reload()}>
                    {t("inbox.reload")}
                  </Button>
                  {denied && onOpenTeamAccess ? (
                    <Button onClick={onOpenTeamAccess}>
                      {t("tenant.actions.openTeamAccess")}
                    </Button>
                  ) : null}
                </>
              )}
            </div>
          )
        ) : null}
        <p
          className={
            notice && !notice.quiet ? styles.notice : "wx-visually-hidden"
          }
          role="status"
        >
          {notice?.text}
        </p>
        {conversationLoading ? (
          <p className={styles.empty}>{t("conversation.loading")}</p>
        ) : detail ? (
          <>
            {detail.recipient_delivery &&
            detail.recipient_delivery.state !== "CLEAR" ? (
              <p
                className={styles.recipientNotice}
                data-recipient-delivery={detail.recipient_delivery.state}
              >
                {t(
                  detail.recipient_delivery.state === "UNCONFIRMED"
                    ? "inbox.email.recipientUnconfirmed"
                    : detail.recipient_delivery.reason === "INVALID_ADDRESS"
                      ? "inbox.email.invalidAddress"
                      : "inbox.email.recipientFailure",
                )}
              </p>
            ) : null}
            <Thread
              articles={articles}
              canLoadOlder={Boolean(articleCursor)}
              detail={detail}
              end={closedCard}
              key={`${scope}:${detail.id}`}
              loadAttachment={onHistory.readAttachment}
              loadingOlder={loadingOlder}
              now={now}
              onDownload={onHistory.download}
              onOlder={onHistory.older}
              onOpenCase={onHistory.openCase}
              onRetry={
                canUpdate && detail.can_reply ? onHistory.retry : undefined
              }
              onSource={selectSource ? onHistory.openSource : undefined}
              pending={outgoingHere}
              readFull={readFull}
              scope={scope}
            />
            <div className={styles.composer} data-composer="" onPaste={onPaste}>
              {composer}
            </div>
          </>
        ) : selectedNumber && error ? null : (
          <div className={styles.empty}>
            <h2>{t("inbox.choose")}</h2>
            {selectedNumber && !error ? <p>{t("inbox.unavailable")}</p> : null}
          </div>
        )}
        {dropping ? (
          <p aria-hidden="true" className={styles.drop}>
            {t("conversation.dropFiles")}
          </p>
        ) : null}
      </div>
      {detail && detailsOpen ? (
        <ConversationDetails
          busy={locked}
          canWrite={canUpdate}
          currentOwnerId={viewerId}
          detail={detail}
          execute={execute}
          onChanged={() => {
            notifyConversationsChanged();
            void loadDetail(detail.id).catch(refreshFailed);
          }}
          onClose={closeDetails}
          onOwnerChange={(ownerId) => {
            if (!locked && ownerId !== detail.owner_id)
              void update(detail, { owner_id: ownerId });
          }}
          onStateChange={(stateId) => {
            if (!locked) void update(detail, { state_id: stateId });
          }}
          onTeamChange={(teamId) => void changeTeam(teamId)}
          recoveryScope={recoveryScope}
        />
      ) : null}
    </section>
  );
}
