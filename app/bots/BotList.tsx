"use client";

import { memo, useEffect, useMemo, useRef, useState } from "react";
import { formatNumber } from "../../lib/i18n/format";
import { Card, EmptyNote, IconTile, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { Row } from "./shared";
import styles from "./bots.module.css";

export type BotStarter = "support" | "lookup" | "handoff";

export type BotFamily = {
  id: string;
  name: string;
  /** Newest first. */
  versions: Row[];
};

/** One entry per bot, in catalog order; each keeps its loaded versions, newest first. */
export function groupBotFamilies(flows: Row[]): BotFamily[] {
  const families = new Map<string, Row[]>();
  for (const flow of flows) {
    const id = String(flow.family_id);
    families.set(id, [...(families.get(id) ?? []), flow]);
  }
  return [...families].map(([id, rows]) => {
    const versions = [...rows].sort(
      (left, right) => Number(right.version) - Number(left.version),
    );
    const named =
      versions.find((version) => version.state === "ACTIVE") ?? versions[0];
    return { id, name: String(named?.name ?? ""), versions };
  });
}

/** A bot is on only while a number uses it; a published bot without a number answers nobody. */
export function botIsOn(familyId: string, assignments: Row[]) {
  return assignments.some(
    (assignment) =>
      assignment.state === "ACTIVE" &&
      String(assignment.flow_family_id) === familyId,
  );
}

export function hasDraftChanges(versions: Row[]) {
  const live = versions.find((version) => version.state === "ACTIVE");
  return versions.some(
    (version) =>
      version.state === "DRAFT" &&
      Number(version.version) > Number(live?.version ?? 0),
  );
}

export function BotStateTags({
  assignments,
  family,
}: {
  assignments: Row[];
  family: BotFamily;
}) {
  const { t } = useI18n();
  return (
    <span className={styles.tags}>
      {botIsOn(family.id, assignments) ? (
        <Tag filled hue="teal" icon="check">
          {t("botList.state.on")}
        </Tag>
      ) : (
        <Tag>{t("botList.state.off")}</Tag>
      )}
      {hasDraftChanges(family.versions) ? (
        <Tag filled hue="amber">
          {t("botList.state.draft")}
        </Tag>
      ) : null}
    </span>
  );
}

const BOT_WINDOW_STEP = 60;

export function BotList({
  assignments,
  canWrite,
  create,
  families,
  loadMore,
  loadingMore,
  nextCursor,
  open,
  paginationError,
  talkingTo,
}: {
  assignments: Row[];
  canWrite: boolean;
  create: (starter: BotStarter) => void;
  families: BotFamily[];
  loadMore: () => void;
  loadingMore: boolean;
  nextCursor: string | null;
  open: (familyId: string) => void;
  paginationError: string | null;
  /** People the bot is talking to now, already formatted. */
  talkingTo: (familyId: string) => string;
}) {
  const { locale, t } = useI18n();
  const [starter, setStarter] = useState<BotStarter>("support");
  const [renderLimit, setRenderLimit] = useState(BOT_WINDOW_STEP);
  const windowSentinel = useRef<HTMLDivElement | null>(null);
  const activeNumberCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const assignment of assignments) {
      if (assignment.state !== "ACTIVE") continue;
      const id = String(assignment.flow_family_id);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return counts;
  }, [assignments]);
  useEffect(() => {
    if (families.length <= renderLimit) return;
    const node = windowSentinel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setRenderLimit((current) => Math.min(families.length, current + BOT_WINDOW_STEP));
        }
      },
      { rootMargin: "240px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [families.length, renderLimit]);
  const windowedFamilies = useMemo(
    () => (families.length > renderLimit ? families.slice(0, renderLimit) : families),
    [families, renderLimit],
  );
  return (
    <div className={styles.stack}>
      {canWrite ? (
        <div className={styles.toolbar}>
          <label>
            <span className="sr-only">{t("bot.flows.starter")}</span>
            <select
              className="bot-starter-select"
              onChange={(event) => setStarter(event.target.value as BotStarter)}
              value={starter}
            >
              <option value="support">{t("bot.flows.supportMenu")}</option>
              <option value="lookup">{t("bot.flows.externalLookup")}</option>
              <option value="handoff">{t("bot.flows.humanHandoff")}</option>
            </select>
          </label>
          <button
            className="button primary small"
            onClick={() => create(starter)}
            type="button"
          >
            <MarketingIcon name="plus" />
            {t("bot.flows.new")}
          </button>
        </div>
      ) : (
        <div className={styles.toolbar}>
          <Tag>{t("automation.common.readOnly")}</Tag>
        </div>
      )}
      <Card
        aria-label={t("bot.tabs.flows")}
        className={`bot-list ${styles.list}`}
        flush
      >
        {families.length ? (
          <>
            <div aria-hidden="true" className={styles.listHead}>
              <span>{t("botList.column.name")}</span>
              <span>{t("botList.column.numbers")}</span>
              <span>{t("botList.column.people")}</span>
              <span>{t("botList.column.status")}</span>
              <span />
            </div>
            {windowedFamilies.map((family) => (
              <BotListRow
                key={family.id}
                family={family}
                assignments={assignments}
                numbers={activeNumberCounts.get(family.id) ?? 0}
                peopleText={t("botList.people", { count: talkingTo(family.id) })}
                locale={locale}
                open={open}
              />
            ))}
            {families.length > windowedFamilies.length ? (
              <div ref={windowSentinel} aria-hidden="true" />
            ) : null}
          </>
        ) : (
          <EmptyNote icon="bot" title={t("bot.flows.emptyTitle")} />
        )}
      </Card>
      {paginationError ? (
        <p className="bot-inline-error" role="alert">
          {paginationError}
        </p>
      ) : null}
      {nextCursor ? (
        <div className={styles.more}>
          <button
            className="button secondary"
            disabled={loadingMore}
            onClick={loadMore}
            type="button"
          >
            {t(loadingMore ? "botList.loadingMore" : "botList.loadMore")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const BotListRow = memo(function BotListRow({
  family,
  assignments,
  numbers,
  peopleText,
  locale,
  open,
}: {
  family: BotFamily;
  assignments: Row[];
  numbers: number;
  peopleText: string;
  locale: "en" | "ar";
  open: (familyId: string) => void;
}) {
  const { t } = useI18n();
  return (
    <article className={styles.item}>
      <div className={styles.name}>
        <IconTile hue="violet" icon="bot" />
        <span>
          <b>{family.name}</b>
        </span>
      </div>
      <span className={styles.quiet}>
        {t(numbers === 1 ? "botList.numbersOne" : "botList.numbers", {
          count: formatNumber(numbers, locale),
        })}
      </span>
      <span className={styles.quiet}>{peopleText}</span>
      <BotStateTags assignments={assignments} family={family} />
      <button
        aria-label={t("botList.open", { name: family.name })}
        className={styles.open}
        onClick={() => open(family.id)}
        type="button"
      >
        <MarketingIcon name="chevronend" />
      </button>
    </article>
  );
});
