"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseConversationPage,
  type Conversation,
} from "../../lib/conversations-contract";
import {
  assignConversation,
  assignmentStorageKey,
  readPendingAssignment,
  settleAssignment,
  type AssignmentTarget,
  type PendingAssignment,
} from "../../lib/conversation-assignment";
import type { InboxDetail } from "../../lib/inbox-contract";
import { formatDuration } from "../../lib/i18n/format";
import { createLatestRequestFence } from "../../lib/operator-ui";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { Card, EmptyNote, IconTile, Row } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { useVisibleRefresh } from "../use-visible-refresh";
import { AssignDialog } from "./AssignDialog";
import styles from "./cases.module.css";

const PAGE = 50;
const waitingFrom = (item: Conversation) => item.waiting_since ?? item.last_at;
const isolate = (value: string) => `\u2068${value}\u2069`;

/** Waiting conversations without an owner. The caller shows it only to supervisors and above. */
export function AssignList({
  execute,
  openGroup,
  openTicket,
  query,
  recoveryScope,
}: {
  execute: WorkspaceExecutor;
  openGroup?: (group: string) => void;
  openTicket?: (ticket: string) => void;
  query: string;
  recoveryScope: string;
}) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  const storageKey = assignmentStorageKey(recoveryScope);
  const [items, setItems] = useState<Conversation[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failure, setFailure] = useState<"unavailable" | "denied" | null>(null);
  const [target, setTarget] = useState<Conversation | null>(null);
  const [pending, setPending] = useState<PendingAssignment | null>(null);
  const [storage, setStorage] = useState<"checking" | "ready" | "blocked">(
    "checking",
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(false);
  const fence = useRef(createLatestRequestFence());

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        setPending(readPendingAssignment(sessionStorage, storageKey));
        setStorage("ready");
      } catch {
        setStorage("blocked");
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [storageKey]);

  const deny = useCallback(() => {
    fence.current.invalidate();
    setItems([]);
    setCursor(null);
    setTarget(null);
    setFailure("denied");
  }, []);

  const load = useCallback(
    async (
      signal?: AbortSignal,
      {
        after,
        background = false,
        limit = PAGE,
      }: { after?: string; background?: boolean; limit?: number } = {},
    ) => {
      const execution = fence.current.begin();
      const current = () =>
        mounted.current &&
        !signal?.aborted &&
        fence.current.isCurrent(execution);
      try {
        const page = parseConversationPage(
          await execute(
            "CONVERSATION_LIST",
            {
              view: "waiting",
              unassigned: true,
              limit,
              ...(query.trim()
                ? { query: Array.from(query.trim()).slice(0, 160).join("") }
                : {}),
              ...(after ? { cursor: after } : {}),
            },
            signal,
          ),
        );
        if (!current()) return;
        setItems((rows) =>
          after
            ? [
                ...rows,
                ...page.items.filter(
                  (item) =>
                    !rows.some(
                      (row) => row.kind === item.kind && row.id === item.id,
                    ),
                ),
              ]
            : page.items,
        );
        setCursor(page.next_cursor);
        setFailure(null);
      } catch (cause) {
        if (!current()) return;
        const status = (cause as { status?: number } | null)?.status;
        if (status === 401 || status === 403) deny();
        else if (!background) {
          if (!after) setItems([]);
          setFailure("unavailable");
        }
      } finally {
        if (current()) setLoading(false);
      }
    },
    [deny, execute, query],
  );

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      void load(controller.signal);
    }, 250);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [load]);

  useVisibleRefresh(
    (signal) =>
      load(signal, {
        background: true,
        limit: Math.min(100, Math.max(PAGE, items.length)),
      }),
    !busy && !target && !loading && !loadingMore && !failure,
  );

  const more = async () => {
    if (!cursor || loadingMore) return;
    setLoadingMore(true);
    await load(undefined, { after: cursor });
    if (mounted.current) setLoadingMore(false);
  };

  const assign = async (detail: InboxDetail, choice: AssignmentTarget) => {
    if (inFlight.current || pending || storage !== "ready") return "UNKNOWN";
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await assignConversation({
        detail,
        execute,
        key: storageKey,
        storage: sessionStorage,
        target: choice,
      });
      if (!mounted.current) return outcome;
      if (outcome === "APPLIED") {
        setTarget(null);
        // Giving it to a team keeps it on this list until a person has it.
        if ("owner_id" in choice)
          setItems((rows) =>
            rows.filter((row) => row.kind === "group" || row.id !== detail.id),
          );
        setNotice(t("caseList.assign.saved"));
        void load(undefined, { background: true });
      } else if (outcome === "STORAGE_UNAVAILABLE") {
        setTarget(null);
        setStorage("blocked");
      } else if (outcome === "DENIED" || outcome === "UNKNOWN") {
        setTarget(null);
        try {
          setPending(readPendingAssignment(sessionStorage, storageKey));
        } catch {
          setStorage("blocked");
        }
        if (outcome === "DENIED") deny();
      } else void load(undefined, { background: true });
      return outcome;
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const check = async (action: "LOOKUP" | "CANCEL_IF_UNADMITTED") => {
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const outcome = await settleAssignment(
        { execute, key: storageKey, storage: sessionStorage },
        pending,
        action,
      );
      if (!mounted.current) return;
      if (outcome === "DENIED") deny();
      if (outcome === "APPLIED" || outcome === "NOT_APPLIED") {
        setPending(null);
        setNotice(
          t(
            outcome === "APPLIED"
              ? "caseList.assign.saved"
              : "caseList.assign.notApplied",
          ),
        );
        void load(undefined, { background: true });
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const blocked = busy || Boolean(pending) || storage !== "ready";
  const rows = [...items].sort(
    (a, b) => Date.parse(waitingFrom(a)) - Date.parse(waitingFrom(b)),
  );

  return (
    <div className={styles.assign}>
      {pending ? (
        <div className={styles.banner} data-tone="warning" role="alert">
          <p>{t("caseList.assign.unknown")}</p>
          <Button loading={busy} onClick={() => void check("LOOKUP")}>
            {t("caseList.assign.check")}
          </Button>
          <Button
            disabled={busy}
            onClick={() => void check("CANCEL_IF_UNADMITTED")}
          >
            {t("caseList.assign.stop")}
          </Button>
        </div>
      ) : null}
      {storage === "blocked" ? (
        <div className={styles.banner} data-tone="danger" role="alert">
          <p>{t("caseList.assign.storage")}</p>
        </div>
      ) : null}
      {notice ? (
        <div className={styles.banner} data-tone="success" role="status">
          <p>{notice}</p>
        </div>
      ) : null}
      {failure ? (
        <div className={styles.banner} data-tone="danger" role="alert">
          <p>{t(`caseList.assign.${failure}`)}</p>
          <Button
            onClick={() => {
              setLoading(true);
              setFailure(null);
              void load();
            }}
          >
            {t("caseList.assign.retry")}
          </Button>
        </div>
      ) : null}
      {loading && !items.length ? (
        <Card>
          <p className={styles.note} role="status">
            {t("caseList.assign.loading")}
          </p>
        </Card>
      ) : null}
      {!loading && !failure && !rows.length ? (
        <Card>
          <EmptyNote
            icon="check"
            title={t(
              query.trim()
                ? "caseList.assign.emptySearch"
                : "caseList.assign.empty",
            )}
          />
        </Card>
      ) : null}
      {rows.length ? (
        <Card
          aria-label={t("caseList.filter.unassigned")}
          className={styles.assignRows}
          flush
        >
          {rows.map((item) => {
            const group = item.kind === "group";
            const ticket = item.ticket_number;
            const open =
              group && openGroup
                ? () => openGroup(item.id)
                : ticket && openTicket
                  ? () => openTicket(ticket)
                  : undefined;
            const wait = formatDuration(
              Math.max(
                60,
                Math.floor((now - Date.parse(waitingFrom(item))) / 60_000) * 60,
              ),
              locale,
            );
            return (
              <Row
                detail={
                  <>
                    <time dateTime={waitingFrom(item)}>
                      {t("caseList.assign.waiting", { time: wait })}
                    </time>
                    {item.team ? (
                      <>
                        {" · "}
                        <bdi>{item.team}</bdi>
                      </>
                    ) : null}
                  </>
                }
                end={
                  // A group chat has no single owner, so it is opened and handled per case.
                  group ? (
                    open ? (
                      <Button
                        aria-label={t("caseList.assign.openFor", {
                          name: isolate(item.name),
                        })}
                        onClick={open}
                      >
                        {t("caseList.assign.open")}
                      </Button>
                    ) : null
                  ) : (
                    <Button
                      aria-label={t("caseList.assign.actionFor", {
                        name: isolate(item.name),
                      })}
                      disabled={blocked}
                      onClick={() => {
                        setNotice(null);
                        setTarget(item);
                      }}
                    >
                      {t("caseList.assign.action")}
                    </Button>
                  )
                }
                key={`${item.kind}:${item.id}`}
                lead={
                  <IconTile
                    hue={group ? "teal" : "gray"}
                    icon={
                      group
                        ? "people"
                        : item.kind === "email"
                          ? "email"
                          : "user"
                    }
                  />
                }
                onOpen={open}
                title={<bdi>{item.name}</bdi>}
              />
            );
          })}
        </Card>
      ) : null}
      {cursor && !failure ? (
        <Button
          className={styles.more}
          loading={loadingMore}
          onClick={() => void more()}
        >
          {t("caseList.assign.more")}
        </Button>
      ) : null}
      {target ? (
        <AssignDialog
          assign={assign}
          busy={busy}
          close={() => {
            if (!inFlight.current) setTarget(null);
          }}
          execute={execute}
          name={target.name}
          onDenied={deny}
          ticketId={target.id}
        />
      ) : null}
    </div>
  );
}
