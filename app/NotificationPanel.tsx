"use client";

import { useLayoutEffect, useRef, type CSSProperties } from "react";
import type { AttentionItem } from "./dashboard-data";
import { EmptyNote, IconButton, IconTile } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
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

/** The list behind the bell. The bell owns opening, closing and the way focus returns. */
export function NotificationPanel({
  items,
  onClose,
  onOpen,
  place,
}: {
  items: AttentionItem[];
  onClose: () => void;
  onOpen: (item: AttentionItem) => void;
  place: CSSProperties;
}) {
  const { t } = useI18n();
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
    // On a phone the panel covers the page, so focus moves into it.
    if (window.matchMedia("(max-width: 760px)").matches) panel.current?.focus();
  }, []);

  return (
    <section
      aria-labelledby="notifications-title"
      className={styles.panel}
      id="notifications"
      popover="manual"
      ref={panel}
      style={place}
      tabIndex={-1}
    >
      <header>
        <h2 id="notifications-title">{t("home.notices.title")}</h2>
        <IconButton
          icon="close"
          label={t("home.notices.close")}
          onClick={onClose}
        />
      </header>
      {groups.length ? (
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
        <EmptyNote icon="check" title={t("home.needsNothing")} />
      )}
    </section>
  );
}
