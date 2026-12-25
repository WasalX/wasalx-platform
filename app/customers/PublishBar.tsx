"use client";

import type { CustomerChanges } from "../../lib/customers";
import { formatNumber } from "../../lib/i18n/format";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import styles from "./customers.module.css";

type Translate = ReturnType<typeof useI18n>["t"];

/** Names what a draft adds, changes and removes, in the words of the list. */
export function changeLabel(
  changes: CustomerChanges,
  locale: "en" | "ar",
  t: Translate,
) {
  const parts = (
    [
      ["customers.publish.added", changes.added],
      ["customers.publish.changed", changes.changed],
      ["customers.publish.removed", changes.removed],
      ["customers.publish.settings", changes.settings],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([key, count]) => t(key, { count: formatNumber(count, locale) }));
  return parts.length ? `${parts.join(" · ")}.` : t("customers.publish.same");
}

export function PublishBar({
  canPublish,
  changes,
  gated,
  liveVersion,
  onOpen,
  onPublish,
  publishing,
  state,
  version,
  waiting,
}: {
  canPublish: boolean;
  /** Null while either list is still loading. */
  changes: CustomerChanges | null;
  /** The list needs connected systems, which are off for this workspace. */
  gated: boolean;
  liveVersion: number | null;
  onOpen: (which: "live" | "waiting") => void;
  onPublish: () => void;
  publishing: boolean;
  /** State of the list on the screen. */
  state: string;
  version: number;
  waiting: boolean;
}) {
  const { locale, t } = useI18n();
  const draft = state === "DRAFT";
  if (state === "ACTIVE" ? !waiting : false) return null;
  const count =
    changes === null
      ? t("customers.publish.waiting")
      : changes.total === 1
        ? t("customers.publish.one")
        : t("customers.publish.count", {
            count: formatNumber(changes.total, locale),
          });
  return (
    <section
      aria-label={t("customers.publish.label")}
      className={styles.publish}
      data-state={state}
    >
      <MarketingIcon name={draft || state === "ACTIVE" ? "send" : "clock"} />
      <div>
        <b role="status">
          {draft || state === "ACTIVE"
            ? count
            : t("customers.publish.old", {
                version: formatNumber(version, locale),
              })}
        </b>
        {draft && changes?.total ? (
          <small>{changeLabel(changes, locale, t)}</small>
        ) : null}
        {draft && gated && canPublish ? (
          <small id="routing-activation-gate">
            {t("routing.detail.externalGate")}
          </small>
        ) : null}
      </div>
      <span>
        {!draft && state === "ACTIVE" ? (
          <button
            className="button secondary small"
            onClick={() => onOpen("waiting")}
            type="button"
          >
            {t("customers.publish.open")}
          </button>
        ) : liveVersion !== null ? (
          <button
            className="button secondary small"
            onClick={() => onOpen("live")}
            type="button"
          >
            {t("customers.publish.live")}
          </button>
        ) : null}
        {draft && canPublish ? (
          <button
            aria-describedby={gated ? "routing-activation-gate" : undefined}
            aria-disabled={gated || undefined}
            className="button primary small"
            disabled={publishing}
            onClick={() => {
              if (!gated) onPublish();
            }}
            type="button"
          >
            {t(
              publishing
                ? "routing.detail.activating"
                : "routing.detail.review",
            )}
          </button>
        ) : null}
      </span>
    </section>
  );
}
