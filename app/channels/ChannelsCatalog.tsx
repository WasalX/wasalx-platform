"use client";

import { memo, useMemo, useState } from "react";
import {
  CAPABILITY_ICONS,
  filterCatalogSummaries,
  summarizeCatalogConnections,
  type CatalogFilter,
  type CatalogStatus,
} from "../../lib/channels-catalog";
import { formatNumber } from "../../lib/i18n/format";
import {
  Card,
  EmptyNote,
  IconTile,
  InfoHint,
  SectionHead,
  Segmented,
  Tag,
  type Hue,
} from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { RecordRow } from "../tenant-ui";
import styles from "./ChannelsCatalog.module.css";

const FILTERS: CatalogFilter[] = ["all", "connected", "available"];
const STATUS_HUE: Record<CatalogStatus, Hue> = {
  active: "teal",
  configured: "amber",
  available: "gray",
  comingSoon: "gray",
};

export const ChannelsCatalog = memo(function ChannelsCatalog({
  rows,
  hasMore,
}: {
  hasMore: boolean;
  rows: readonly RecordRow[];
}) {
  const { t, locale } = useI18n();
  const [filter, setFilter] = useState<CatalogFilter>("all");
  const summaries = useMemo(() => summarizeCatalogConnections(rows), [rows]);
  const visible = filterCatalogSummaries(summaries, filter);
  return (
    <section
      aria-labelledby="channels-catalog-title"
      className={styles.section}
    >
      <div className={styles.heading}>
        <SectionHead
          id="channels-catalog-title"
          title={t("channels.catalog.title")}
        />
        <Segmented<CatalogFilter>
          label={t("channels.catalog.filterLabel")}
          onChange={setFilter}
          options={FILTERS.map((value) => ({
            value,
            label: t(`channels.catalog.filter.${value}`),
            count: formatNumber(
              filterCatalogSummaries(summaries, value).length,
              locale,
            ),
          }))}
          value={filter}
        />
      </div>
      <Card as="div" className={styles.card}>
        {visible.length ? (
          <ul className={styles.list}>
            {visible.map(
              ({
                provider,
                nameKey,
                hue,
                icon,
                capabilities,
                active,
                status,
              }) => {
                const name = t(nameKey);
                const count =
                  formatNumber(active, locale) + (hasMore ? "+" : "");
                const countLabel = t("channels.catalog.activeCount", { count });
                return (
                  <li
                    className={styles.row}
                    data-catalog-provider={provider}
                    key={provider}
                  >
                    <IconTile hue={hue} icon={icon} />
                    <b className={styles.name}>{name}</b>
                    <span className={styles.count} title={countLabel}>
                      <span aria-hidden="true">{count}</span>
                      <span className="sr-only">{countLabel}</span>
                    </span>
                    <Tag
                      className={styles.status}
                      filled={STATUS_HUE[status] !== "gray"}
                      hue={STATUS_HUE[status]}
                    >
                      {t(`channels.catalog.status.${status}`)}
                    </Tag>
                    {capabilities && (
                      <span className={styles.capabilities}>
                        {capabilities.map((key) => (
                          <span
                            aria-hidden="true"
                            key={key}
                            title={t(`channels.catalog.capability.${key}`)}
                          >
                            <MarketingIcon name={CAPABILITY_ICONS[key]} />
                          </span>
                        ))}
                        <InfoHint
                          label={t("channels.catalog.capabilitiesFor", {
                            name,
                          })}
                        >
                          {capabilities.map((key) => (
                            <span key={key} className={styles.detail}>
                              <MarketingIcon name={CAPABILITY_ICONS[key]} />
                              {t(`channels.catalog.capability.${key}`)}
                            </span>
                          ))}
                        </InfoHint>
                      </span>
                    )}
                  </li>
                );
              },
            )}
          </ul>
        ) : (
          <EmptyNote
            icon="plugin"
            title={t("channels.catalog.emptyConnected")}
          />
        )}
      </Card>
    </section>
  );
});
