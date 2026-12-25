"use client";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { formatNumber } from "../../lib/i18n/format.ts";
import { isAbortError } from "../../lib/bot-conversations";
import { Card, IconTile, Row } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import {
  isOpaqueIdentifier,
  type RecordRow,
  RelativeTime,
  Status,
} from "../tenant-ui";
import styles from "./number.module.css";

const OPEN_KEY = "wasalx:number-open";

// A sign-in step leaves this page, so the open sections come back with it.
function openSections(): string[] {
  try {
    const stored: unknown = JSON.parse(
      sessionStorage.getItem(OPEN_KEY) ?? "[]",
    );
    return Array.isArray(stored)
      ? stored.filter((entry) => typeof entry === "string")
      : [];
  } catch {
    return [];
  }
}

/**
 * A folded part of the number page. Its content stays mounted, so checks and recovery keep running,
 * and the title shows a mark while a problem waits inside.
 */
export function Fold({
  attention = false,
  children,
  id,
  title,
}: {
  /** Opens the section when the number needs it. */
  attention?: boolean;
  children: ReactNode;
  id: string;
  title: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(
    () => attention || openSections().includes(id),
  );
  const [needed, setNeeded] = useState(attention);
  if (needed !== attention) {
    setNeeded(attention);
    if (attention) setOpen(true);
  }
  return (
    <details
      className={styles.fold}
      data-number-section={id}
      onToggle={(event) => {
        if (event.target !== event.currentTarget) return;
        const next = event.currentTarget.open;
        setOpen(next);
        try {
          const others = openSections().filter((entry) => entry !== id);
          sessionStorage.setItem(
            OPEN_KEY,
            JSON.stringify(next ? [...others, id] : others),
          );
        } catch {
          // Without session storage the sections just start folded.
        }
      }}
      open={open}
    >
      <summary>
        <span>{title}</span>
        <span className={styles.problem}>
          <MarketingIcon name="alert" />
          {t("number.needsAttention")}
        </span>
        <MarketingIcon name="chevrondown" />
      </summary>
      <div className={styles.foldBody}>{children}</div>
    </details>
  );
}

/** What this number is for: private chats and groups, each opening its own screen. */
export function UsedIn({
  canReadBots,
  connectionId,
  groupCount,
  groups,
  openView,
}: {
  canReadBots: boolean;
  connectionId: string;
  groupCount: number;
  groups?: RecordRow[];
  openView?: (view: "automation" | "groups") => void;
}) {
  const { locale, t } = useI18n();
  const [bots, setBots] = useState<string[] | null>(null);
  useEffect(() => {
    if (!canReadBots) return;
    const controller = new AbortController();
    void fetch("/api/bot-flows/assignments", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const rows = (await response.json()) as RecordRow[];
        setBots([
          ...new Set(
            rows
              .filter(
                (row) =>
                  row.connection_id === connectionId && row.state === "ACTIVE",
              )
              .map((row) => String(row.flow_name ?? "")),
          ),
        ]);
      })
      // The bot name is extra; the row still opens the bots screen.
      .catch(() => undefined);
    return () => controller.abort();
  }, [canReadBots, connectionId]);
  const own = groups?.filter((row) => row.connection_id === connectionId) ?? [];
  const withoutTeam =
    own.length >= groupCount
      ? own.filter((row) => row.enabled && !row.zammad_group).length
      : 0;
  const open = (view: "automation" | "groups") =>
    openView && {
      onOpen: () => openView(view),
      end: <MarketingIcon name="chevronend" />,
    };
  return (
    <Card aria-labelledby="number-used-title" className={styles.list} flush>
      <h3 id="number-used-title">{t("number.usedIn")}</h3>
      <Row
        lead={<IconTile icon="user" />}
        title={t("number.privateChats")}
        detail={
          bots === null ? undefined : bots.length ? (
            <bdi dir="auto">{bots.join(", ")}</bdi>
          ) : (
            t("number.noBot")
          )
        }
        {...open("automation")}
      />
      <Row
        lead={<IconTile icon="people" />}
        title={t("number.groups")}
        detail={t(
          withoutTeam ? "number.groupsWithoutTeam" : "number.groupsConnected",
          {
            count: formatNumber(groupCount, locale),
            missing: formatNumber(withoutTeam, locale),
          },
        )}
        {...open("groups")}
      />
    </Card>
  );
}

// Looking at a code or checking eligibility changes nothing, so it is not history.
const READ_ONLY_ACTIONS =
  /^connection\.(?:auth_\w+_viewed|meta_groups_capability_checked)$/u;
const CHANGE_LABELS: Record<string, string> = {
  created: "number.change.created",
  start_requested: "number.change.start",
  restart_requested: "number.change.reconnect",
  pause_requested: "number.change.pause",
  disconnect_requested: "number.change.disconnect",
  sync_groups_requested: "number.change.groups",
  auth_scan_completed: "number.change.scanned",
  auth_action_failed: "number.change.signInFailed",
  reauth_requested: "number.change.signInAgain",
  meta_credential_rotated: "number.change.token",
  duplicate_identity_rejected: "number.change.duplicate",
};

/** The latest connection request, then what people changed on this number. */
export function RecentChanges({
  canReadAudit,
  children,
  connectionId,
  operation,
  revision,
}: {
  canReadAudit: boolean;
  children?: ReactNode;
  connectionId: string;
  operation: { label: string; requestedAt: unknown; state: unknown } | null;
  /** A new value reads the history again. */
  revision: unknown;
}) {
  const { t } = useI18n();
  const [changes, setChanges] = useState<RecordRow[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch(
          `/api/audit?targetId=${encodeURIComponent(connectionId)}`,
          { cache: "no-store", signal },
        );
        if (!response.ok) throw new Error("Change history is unavailable");
        const rows = (await response.json()) as RecordRow[];
        if (signal?.aborted) return;
        setChanges(
          rows
            .filter((row) => !READ_ONLY_ACTIONS.test(String(row.action)))
            .slice(0, 6),
        );
        setFailed(false);
      } catch (error) {
        if (!signal?.aborted && !isAbortError(error)) setFailed(true);
      }
    },
    [connectionId],
  );
  useEffect(() => {
    if (!canReadAudit) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => void load(controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [canReadAudit, load, revision]);
  return (
    <Card aria-labelledby="latest-operation-title" className={styles.changes}>
      <h3 id="latest-operation-title">{t("number.recentChanges")}</h3>
      {operation ? (
        <div className="connection-detail-operation">
          <b>{operation.label}</b>
          <Status value={operation.state} />
          <small>
            <RelativeTime value={operation.requestedAt} pastOnly />
          </small>
        </div>
      ) : changes?.length ? null : (
        <p className={styles.quiet}>{t("number.noChanges")}</p>
      )}
      {children}
      {changes?.length ? (
        <ol aria-label={t("number.earlierChanges")}>
          {changes.map((change) => {
            const actor = String(
              change.actor_display_name ?? change.actor ?? "",
            ).trim();
            return (
              <li key={String(change.id)}>
                <b>
                  {t(
                    CHANGE_LABELS[
                      String(change.action).replace(/^connection\./u, "")
                    ] ?? "number.change.updated",
                  )}
                </b>
                {change.actor_type === "USER" &&
                actor &&
                !isOpaqueIdentifier(actor) ? (
                  <bdi dir="auto">{actor}</bdi>
                ) : null}
                <small>
                  <RelativeTime value={change.created_at} pastOnly />
                </small>
              </li>
            );
          })}
        </ol>
      ) : null}
      {failed ? (
        <div className={styles.quiet} role="status">
          <span>{t("number.changesFailed")}</span>
          <button
            className="button small secondary"
            onClick={() => void load()}
            type="button"
          >
            {t("common.actions.retry")}
          </button>
        </div>
      ) : null}
    </Card>
  );
}
