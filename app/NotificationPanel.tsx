"use client";

import { useLayoutEffect, useRef } from "react";
import type { StoredAlert, StoredAlertPage } from "../lib/notifications";
import type { AttentionItem, DashboardData } from "./dashboard-data";
import { EmptyNote, IconTile, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useHelpDeskNotChecked } from "./HelpDeskCheck";
import { useI18n } from "./I18nProvider";
import { MarketingIcon, type IconName } from "./MarketingIcon";
import styles from "./NotificationCenter.module.css";
import { RelativeTime } from "./tenant-ui";

type StoredAlerts = {
  page: StoredAlertPage;
  busy: boolean;
  problem: boolean;
  open: (alert: StoredAlert) => void;
  readAll: () => void;
  loadOlder: () => void;
};

const categoryIcons: Record<string, IconName> = {
  numbers: "phone",
  messages: "send",
  security: "lock",
  billing: "money",
  workspace: "sliders",
  integrations: "plugin",
};

function NoticeRow({
  item,
  onOpen,
}: {
  item: AttentionItem;
  onOpen: (item: AttentionItem) => void;
}) {
  return (
    <li>
      <button onClick={() => onOpen(item)} type="button">
        <IconTile filled hue={item.hue} icon={item.icon} />
        <span className={styles.text}>
          <b>{item.title}</b>
          <small>{item.detail}</small>
        </span>
        <span aria-hidden="true" className={styles.chevron}>
          <MarketingIcon name="chevronend" />
        </span>
      </button>
    </li>
  );
}

function StoredRow({
  alert,
  onOpen,
}: {
  alert: StoredAlert;
  onOpen: (alert: StoredAlert) => void;
}) {
  const { locale, t } = useI18n();
  const { title, body } = alert.text[locale];
  return (
    <li>
      <button onClick={() => onOpen(alert)} type="button">
        <IconTile
          filled
          hue={alert.resolved_at ? "gray" : "amber"}
          icon={categoryIcons[alert.category] ?? "bell"}
        />
        <span className={styles.text}>
          <b>{title}</b>
          <small>{body}</small>
          <small>
            <RelativeTime pastOnly value={alert.raised_at} />
          </small>
        </span>
        {alert.resolved_at ? (
          <Tag hue="teal">{t("home.notices.solved")}</Tag>
        ) : null}
        <span aria-hidden="true" className={styles.chevron}>
          <MarketingIcon name="chevronend" />
        </span>
      </button>
    </li>
  );
}

function StoredList({ stored }: { stored: StoredAlerts }) {
  const { t } = useI18n();
  const isNew = (alert: StoredAlert) => !alert.read_at && !alert.resolved_at;
  const groups = [
    {
      id: "new",
      title: t("home.notices.new"),
      items: stored.page.items.filter(isNew),
    },
    {
      id: "earlier",
      title: t("home.notices.earlier"),
      items: stored.page.items.filter((alert) => !isNew(alert)),
    },
  ].filter((group) => group.items.length > 0);
  return (
    <>
      {groups.map((group) => (
        <div className={styles.group} key={group.id}>
          <h3 id={`notifications-${group.id}`}>{group.title}</h3>
          <ul aria-labelledby={`notifications-${group.id}`}>
            {group.items.map((alert) => (
              <StoredRow alert={alert} key={alert.id} onOpen={stored.open} />
            ))}
          </ul>
        </div>
      ))}
      {stored.problem ? (
        <p className={styles.problem} role="alert">
          {t("home.notices.failed")}
        </p>
      ) : null}
      {stored.page.next_cursor ? (
        <Button loading={stored.busy} onClick={stored.loadOlder}>
          {t("home.notices.loadOlder")}
        </Button>
      ) : null}
    </>
  );
}

/** The list behind the bell. The bell owns opening, closing and the way focus returns. */
export function NotificationPanel({
  health,
  items,
  onChoose,
  onClose,
  onOpen,
  stored,
}: {
  health?: DashboardData["health"];
  items: AttentionItem[];
  /** Opens the person's own choice of alerts. */
  onChoose?: () => void;
  onClose: () => void;
  onOpen: (item: AttentionItem) => void;
  /** Absent until stored alerts load, and where alerts are not stored. */
  stored?: StoredAlerts;
}) {
  const { t } = useI18n();
  const notChecked = useHelpDeskNotChecked(health);
  const panel = useRef<HTMLElement>(null);
  const groups = (
    [
      ["number", t("home.notices.numbers")],
      ["message", t("home.notices.messages")],
      ["helpDesk", t("home.notices.helpDesk")],
    ] as const
  )
    .map(([kind, title]) => ({
      kind,
      title,
      items: items.filter((item) => item.kind === kind),
    }))
    .filter((group) => group.items.length > 0);

  useLayoutEffect(() => {
    // The top layer keeps the panel above and outside the rail, whatever the rail clips.
    panel.current?.showPopover?.();
    // The list covers the page, so focus moves into it.
    panel.current?.focus();
  }, []);

  return (
    <section
      aria-labelledby="notifications-title"
      className={styles.panel}
      id="notifications"
      popover="manual"
      ref={panel}
      tabIndex={-1}
    >
      <header>
        <h2 id="notifications-title">{t("home.notices.title")}</h2>
        <button
          aria-label={t("home.notices.close")}
          onClick={onClose}
          title={t("home.notices.close")}
          type="button"
        >
          <MarketingIcon name="close" />
          <MarketingIcon name="chevronstart" />
        </button>
      </header>
      {onChoose || stored?.page.unread ? (
        <div className={styles.actions}>
          {stored?.page.unread ? (
            <Button loading={stored.busy} onClick={stored.readAll}>
              {t("home.notices.readAll")}
            </Button>
          ) : null}
          {onChoose ? (
            <Button onClick={onChoose}>{t("home.notices.choose")}</Button>
          ) : null}
        </div>
      ) : null}
      {groups.length || stored?.page.items.length ? (
        groups.map((group) => (
          <div className={styles.group} key={group.kind}>
            <h3 id={`notifications-${group.kind}`}>{group.title}</h3>
            <ul aria-labelledby={`notifications-${group.kind}`}>
              {group.items.map((item) => (
                <NoticeRow item={item} key={item.id} onOpen={onOpen} />
              ))}
            </ul>
          </div>
        ))
      ) : (
        <EmptyNote
          icon={notChecked ? "clock" : "check"}
          title={notChecked ?? t("home.needsNothing")}
        />
      )}
      {stored?.page.items.length ? <StoredList stored={stored} /> : null}
    </section>
  );
}
