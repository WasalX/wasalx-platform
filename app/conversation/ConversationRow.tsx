"use client";

import { memo, type ReactNode } from "react";
import {
  channelBadgeFor,
  channelText,
  resolveConversationChannel,
} from "../../lib/channels-catalog";
import type { Conversation } from "../../lib/conversations-contract";
import { conversationKey, waitFor } from "../../lib/conversation-list";
import {
  formatDateTime,
  formatInitials,
  formatNumber,
} from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { Avatar, Tag, hueFor } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { placeProps } from "./virtual-window";
import styles from "./ConversationList.module.css";

const ALL_TAGS = 3;

export function waitTime(since: string, now: number, locale: Locale) {
  const { value, unit } = waitFor(since, now);
  return formatNumber(value, locale, {
    style: "unit",
    unit,
    unitDisplay: "short",
  });
}

/** Today and the last hours show the time, the last week the weekday, anything older the date. */
export function rowTime(at: string, now: number, locale: Locale) {
  const day = (value: string | number) =>
    formatDateTime(value, locale, { dateStyle: "short" });
  if (day(at) === day(now) || now - Date.parse(at) < 12 * 3_600_000)
    return formatDateTime(at, locale, { hour: "numeric", minute: "2-digit" });
  return now - Date.parse(at) < 6 * 86_400_000
    ? formatDateTime(at, locale, { weekday: "short" })
    : formatDateTime(at, locale, { day: "numeric", month: "short" });
}

/** `wait` and `time` are text, so a row draws again only when they read differently. */
export const ConversationRow = memo(function ConversationRow({
  count = 0,
  item,
  long,
  onOpen,
  place,
  selected,
  time,
  wait,
}: {
  /** With `place`: where the row stands in a list that is only partly in the page. */
  count?: number;
  item: Conversation;
  long: boolean;
  onOpen: (item: Conversation) => void;
  place?: number;
  selected: boolean;
  time: string;
  wait: string | null;
}) {
  const { t, locale } = useI18n();
  const channel = resolveConversationChannel(item);
  const badge = channelBadgeFor(channel);
  const channelLabel = channelText[locale](`channels.type.${channel}`);
  const status: ReactNode[] = [];
  if (item.closed)
    status.push(
      <Tag filled icon="check" key="closed">
        {t("inboxList.closed")}
      </Tag>,
    );
  if (item.delivery_failed)
    status.push(
      <Tag filled hue="coral" icon="alert" key="failed">
        {t("inboxList.notSent")}
      </Tag>,
    );
  if (wait)
    status.push(
      <Tag filled hue={long ? "coral" : "amber"} icon="clock" key="waiting">
        {t("inboxList.waiting", { time: wait })}
      </Tag>,
    );
  if (item.bot)
    status.push(
      <Tag hue="violet" icon="bot" key="bot">
        {t("inboxList.bot")}
      </Tag>,
    );
  if (item.mine)
    status.push(
      <Tag hue="violet" icon="user" key="owner">
        {t("inboxList.yours")}
      </Tag>,
    );
  else if (item.owner)
    status.push(
      <Tag icon="user" key="owner">
        {item.owner}
      </Tag>,
    );
  const tags = item.tags.map((tag) => (
    <Tag hue={hueFor(tag)} key={`tag:${tag}`}>
      {tag}
    </Tag>
  ));
  // What needs attention, then what it is about; a narrow row drops the rest.
  const shown = [
    ...status.slice(0, 1),
    ...tags.slice(0, 1),
    ...status.slice(1),
    ...tags.slice(1),
  ].slice(0, ALL_TAGS);
  // A group preview already names its sender.
  const preview =
    item.preview && item.kind !== "group" && item.last_sender === "agent"
      ? t("inboxList.fromTeam", { text: item.preview })
      : item.preview && item.kind !== "group" && item.last_sender === "bot"
        ? t("inboxList.fromBot", { text: item.preview })
        : item.preview || item.title;
  return (
    <li {...placeProps(place !== undefined, place ?? 0, count)}>
      <button
        aria-current={selected ? "true" : undefined}
        className={styles.row}
        data-conversation={conversationKey(item)}
        onClick={() => onOpen(item)}
        type="button"
      >
        <Avatar
          badge={item.kind === "group" ? "groups" : undefined}
          initials={formatInitials(item.name, locale)}
          name={item.name}
        />
        <span className={styles.rowText}>
          <span className={styles.rowLine}>
            <b className={styles.name} dir="auto">
              {item.name}
            </b>
            <span
              aria-hidden="true"
              className={styles.channelBadge}
              data-channel={channel}
              data-hue={badge.hue}
              title={channelLabel}
            >
              <MarketingIcon name={badge.icon} />
            </span>
            <span className="sr-only">
              {" "}
              {channelLabel}{" "}
              {item.kind === "group" ? t("inboxList.group") : null}
              {item.ticket_number ? (
                <bdi>#{item.ticket_number}</bdi>
              ) : null}{" "}
            </span>
            <time className={styles.time} dateTime={item.last_at}>
              {time}
            </time>
          </span>
          <span className={styles.rowLine}>
            <span className={styles.preview} dir="auto">
              {preview}
            </span>
            {item.unread ? (
              <span className={styles.unread}>
                <span aria-hidden="true">
                  {formatNumber(item.unread, locale)}
                </span>
                <span className="sr-only">
                  {t("inboxList.unread", {
                    count: formatNumber(item.unread, locale),
                  })}
                </span>
              </span>
            ) : null}
          </span>
          {shown.length ? <span className={styles.tags}>{shown}</span> : null}
        </span>
      </button>
    </li>
  );
});
