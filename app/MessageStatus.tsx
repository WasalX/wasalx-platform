"use client";
import { formatDateTime, formatNumber } from "../lib/i18n/format.ts";
import type { MessageKey } from "../lib/i18n/messages/index.ts";
import { Tag, type Hue } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import type { IconName } from "./MarketingIcon";
import styles from "./Deliveries.module.css";

type StatusView = {
  filled: boolean;
  hue: Hue;
  icon: IconName;
  label: MessageKey;
};

const view = (
  label: MessageKey,
  hue: Hue,
  icon: IconName,
  filled = true,
): StatusView => ({ filled, hue, icon, label });

const NOT_SENT = view("activity.status.notSent", "coral", "alert");
const WAITING = view("activity.status.waiting", "amber", "clock");
const SENDING = view("activity.status.sending", "amber", "clock");
const CANCELED = view("activity.status.canceled", "gray", "close");

const STATUS_VIEWS = new Map<string, StatusView>([
  ["READ", view("activity.status.read", "teal", "check", false)],
  ["DELIVERED", view("activity.status.delivered", "teal", "check", false)],
  ["SENT", view("activity.status.sent", "gray", "check", false)],
  ["PENDING", WAITING],
  ["QUEUED", WAITING],
  ["HELD", WAITING],
  ["BLOCKED", WAITING],
  ["CLAIMED", SENDING],
  ["SENDING", SENDING],
  ["FAILED_RETRYABLE", NOT_SENT],
  ["FAILED_TERMINAL", NOT_SENT],
  ["OUTCOME_UNKNOWN", view("activity.status.notConfirmed", "amber", "clock")],
  ["CANCELLED", CANCELED],
  ["PRIVACY_CANCELLED", CANCELED],
]);

const UNKNOWN_STATUS = view("activity.status.unknown", "gray", "info");

/** One plain word, color and icon for each state of a sent message. */
export function messageStatusView(state: unknown): StatusView {
  return STATUS_VIEWS.get(String(state ?? "").toUpperCase()) ?? UNKNOWN_STATUS;
}

export function MessageStatus({ state }: { state: unknown }) {
  const { t } = useI18n();
  const { filled, hue, icon, label } = messageStatusView(state);
  return (
    <Tag
      className={`message-status ${filled ? "" : styles.plainStatus}`}
      filled
      hue={hue}
      icon={icon}
    >
      {t(label)}
    </Tag>
  );
}

/** The exact moment: tries minutes apart all read "2 hours ago" otherwise. */
function EventTime({ value }: { value: Date }) {
  const { locale } = useI18n();
  const text = formatDateTime(value, locale);
  return (
    <time dateTime={value.toISOString()} title={text}>
      {text}
    </time>
  );
}

type Row = Record<string, unknown>;
type TimelineEvent = {
  detail: string | null;
  hue: Hue;
  key: string;
  label: string;
  time: Date | null;
};

const eventTime = (value: unknown) => {
  if (!value) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

const TRY_KEYS: Record<number, MessageKey> = {
  1: "activity.timeline.try.1",
  2: "activity.timeline.try.2",
  3: "activity.timeline.try.3",
};

function tryResult(state: unknown): MessageKey | null {
  const value = String(state ?? "").toUpperCase();
  if (["SENT", "DELIVERED", "READ"].includes(value))
    return "activity.timeline.result.accepted";
  if (value.startsWith("FAILED")) return "activity.timeline.result.failed";
  if (value === "OUTCOME_UNKNOWN") return "activity.timeline.result.unknown";
  if (["CLAIMED", "SENDING"].includes(value))
    return "activity.timeline.result.sending";
  return null;
}

/** Everything recorded about one message, oldest first. */
export function MessageTimeline({
  attempts,
  createdAt,
  receipts,
}: {
  attempts: readonly Row[];
  createdAt: unknown;
  receipts: readonly Row[];
}) {
  const { locale, t } = useI18n();
  const events: TimelineEvent[] = [];
  if (eventTime(createdAt)) {
    events.push({
      detail: null,
      hue: "gray",
      key: "created",
      label: t("activity.timeline.created"),
      time: eventTime(createdAt),
    });
  }
  for (const attempt of attempts) {
    const number = Number(attempt.attempt_number);
    const known = TRY_KEYS[number];
    const result = tryResult(attempt.state);
    events.push({
      detail: result ? t(result) : null,
      hue: result
        ? messageStatusView(attempt.state).hue
        : ("gray" satisfies Hue),
      key: `try-${String(attempt.id)}`,
      label: known
        ? t(known)
        : t("activity.timeline.try", { number: formatNumber(number, locale) }),
      time: eventTime(attempt.started_at),
    });
  }
  for (const receipt of receipts) {
    // One group member's receipt, or a late one, never changes the message's own status.
    const observed = receipt.receipt_scope === "PARTICIPANT_OBSERVED";
    const ignored = receipt.applied_state === "IGNORED";
    const failed = receipt.receipt_status === "FAILED";
    const status = messageStatusView(receipt.receipt_status);
    events.push({
      detail: observed
        ? t("tenant.deliveries.detail.observedBody")
        : ignored
          ? t("tenant.deliveries.detail.ignoredBody")
          : null,
      hue: observed || ignored ? "gray" : failed ? "coral" : status.hue,
      key: `receipt-${String(receipt.id)}`,
      label: failed ? t("activity.timeline.receiptFailed") : t(status.label),
      time: eventTime(receipt.provider_timestamp),
    });
  }
  // Array sort is stable, so events at the same moment keep the order above.
  events.sort(
    (a, b) =>
      (a.time?.getTime() ?? Infinity) - (b.time?.getTime() ?? Infinity) || 0,
  );
  if (!events.length)
    return (
      <p className={styles.timelineEmpty}>{t("activity.timeline.empty")}</p>
    );
  return (
    <ol className={`message-timeline ${styles.timeline}`}>
      {events.map((event) => (
        <li key={event.key}>
          <i aria-hidden="true" data-hue={event.hue} />
          <span>
            <b>{event.label}</b>
            {event.detail ? <small>{event.detail}</small> : null}
          </span>
          {event.time ? <EventTime value={event.time} /> : null}
        </li>
      ))}
    </ol>
  );
}
