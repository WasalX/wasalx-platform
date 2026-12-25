"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { EmptyNote, IconTile } from "./design-system/kit";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  attentionItems,
  attentionTotal,
  type AttentionItem,
  type DashboardData,
  type NavigationTarget,
} from "./dashboard-data";
import styles from "./NotificationCenter.module.css";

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

export function NotificationCenter({
  canManageTeam = false,
  data,
  navigate,
  canReadReview,
}: {
  canManageTeam?: boolean;
  data: DashboardData;
  navigate: (view: string, target?: NavigationTarget) => void;
  canReadReview: boolean;
}) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus)
      window.requestAnimationFrame(() => trigger.current?.focus());
  }, []);
  const openItem = useCallback(
    (item: AttentionItem) => {
      close(true);
      navigate(item.action?.view ?? "overview", item.action?.target);
    },
    [close, navigate],
  );
  const items = attentionItems(data, {
    canManageTeam,
    canReadReview,
    locale,
    t,
  });
  const total = attentionTotal(items);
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

  useEffect(() => {
    if (!open) return;
    // The top layer keeps the panel above and outside the rail, whatever the rail clips.
    panel.current?.showPopover?.();
    // The list covers the page, so focus moves into it.
    panel.current?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!container.current?.contains(event.target as Node)) close();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(true);
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [close, open]);

  return (
    <div
      className="notification-center"
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (open && next && !event.currentTarget.contains(next)) close();
      }}
      ref={container}
    >
      <button
        ref={trigger}
        className="icon-button notification"
        aria-label={
          total === 1
            ? t("home.notices.count.one")
            : t("home.notices.count", { count: formatNumber(total, locale) })
        }
        aria-expanded={open}
        aria-controls="notifications"
        onClick={() => (open ? close() : setOpen(true))}
        type="button"
      >
        <MarketingIcon name="bell" />
        {total ? <i /> : null}
      </button>
      {open ? (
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
              onClick={() => close(true)}
              title={t("home.notices.close")}
              type="button"
            >
              <MarketingIcon name="close" />
              <MarketingIcon name="chevronstart" />
            </button>
          </header>
          {groups.length ? (
            groups.map((group) => (
              <div className={styles.group} key={group.kind}>
                <h3 id={`notifications-${group.kind}`}>{group.title}</h3>
                <ul aria-labelledby={`notifications-${group.kind}`}>
                  {group.items.map((item) => (
                    <NoticeRow item={item} key={item.id} onOpen={openItem} />
                  ))}
                </ul>
              </div>
            ))
          ) : (
            <EmptyNote icon="check" title={t("home.needsNothing")} />
          )}
        </section>
      ) : null}
    </div>
  );
}
