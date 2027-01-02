"use client";

import {
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import {
  getConnectionCatalog,
  type ConnectionCatalogTotal,
} from "../../lib/connection-catalog";
import {
  CAPABILITY_ICONS,
  channelText,
  filterCatalogSummaries,
  summarizeCatalogConnections,
  type CatalogAccess,
  type ChannelSetup,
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
import { SectionLoading } from "../tenant-ui";
import { Button } from "../design-system/primitives";
import { usePreserveSectionFocus } from "../ModalDialog";
import styles from "./ChannelsCatalog.module.css";

export type { ChannelSetup } from "../../lib/channels-catalog";

const FILTERS: CatalogFilter[] = ["all", "connected", "available"];
const STATUS_HUE: Record<CatalogStatus, Hue> = {
  active: "teal",
  configured: "amber",
  available: "gray",
  unconfigured: "gray",
  preview: "gray",
};

export const ChannelsCatalog = memo(function ChannelsCatalog({
  refreshKey,
  ...access
}: CatalogAccess & {
  /** Refresh with a new dashboard snapshot, never a page continuation or local filter. */
  refreshKey: object;
}) {
  const { locale, t } = useI18n();
  const label = channelText[locale];
  const shell = useRef<HTMLElement>(null);
  usePreserveSectionFocus(shell);
  const [filter, setFilter] = useState<CatalogFilter>("all");
  const [attempt, setAttempt] = useState(0);
  const reload = useCallback(() => setAttempt((value) => value + 1), []);
  const [totals, setTotals] = useState<
    ConnectionCatalogTotal[] | "failed" | null
  >(null);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void getConnectionCatalog(signal).then(
      (rows) => {
        if (!signal.aborted) setTotals(rows);
      },
      () => {
        if (!signal.aborted) setTotals("failed");
      },
    );
    return () => controller.abort();
  }, [refreshKey, attempt]);
  const summaries = Array.isArray(totals)
    ? summarizeCatalogConnections(totals, access)
    : null;
  const visible = summaries && filterCatalogSummaries(summaries, filter);
  return (
    <section
      ref={shell}
      aria-labelledby="channels-catalog-title"
      className={styles.section}
    >
      <div className={styles.heading}>
        <SectionHead
          id="channels-catalog-title"
          title={label("channels.catalog.title")}
          action={
            summaries && (
              <span className={styles.legend} aria-hidden="true">
                {label("channels.catalog.legend")}
              </span>
            )
          }
        />
        {summaries && (
          <Segmented<CatalogFilter>
            label={label("channels.catalog.filterLabel")}
            onChange={setFilter}
            options={FILTERS.map((value) => ({
              value,
              label: label(`channels.catalog.filter.${value}`),
              count: formatNumber(
                filterCatalogSummaries(summaries, value).length,
                locale,
              ),
            }))}
            value={filter}
          />
        )}
      </div>
      <Card as="div" className={styles.card}>
        {totals === "failed" ? (
          <div role="alert" className={styles.failure}>
            {label("channels.catalog.failed")}
            <Button
              onClick={() => {
                setTotals(null);
                reload();
              }}
            >
              {t("common.actions.retry")}
            </Button>
          </div>
        ) : !visible ? (
          <SectionLoading />
        ) : visible.length ? (
          <ul className={styles.list}>
            {visible.map(
              ({
                provider,
                nameKey,
                hue,
                icon,
                capabilities,
                active,
                configured,
                setup,
                status,
              }) => {
                const name = label(nameKey);
                const count = formatNumber(active, locale);
                const total = formatNumber(configured, locale);
                const countLabel = label("channels.catalog.counts", {
                  count,
                  total,
                });
                return (
                  <li
                    className={styles.row}
                    data-catalog-provider={provider}
                    key={provider}
                  >
                    <IconTile hue={hue} icon={icon} />
                    <b className={styles.name}>{name}</b>
                    {status !== "preview" && (
                      <span className={styles.count} title={countLabel}>
                        <bdi aria-hidden="true" dir="ltr">
                          {count} / {total}
                        </bdi>
                        <span className="sr-only">{countLabel}</span>
                      </span>
                    )}
                    <Tag
                      className={styles.status}
                      filled={STATUS_HUE[status] !== "gray"}
                      hue={STATUS_HUE[status]}
                    >
                      {label(`channels.catalog.status.${status}`)}
                    </Tag>
                    {capabilities && status !== "preview" && (
                      <span className={styles.capabilities}>
                        {capabilities.map((key) => (
                          <span
                            aria-hidden="true"
                            key={key}
                            title={label(`channels.catalog.capability.${key}`)}
                          >
                            <MarketingIcon name={CAPABILITY_ICONS[key]} />
                          </span>
                        ))}
                        <InfoHint
                          label={label("channels.catalog.capabilitiesFor", {
                            name,
                          })}
                        >
                          {capabilities.map((key) => (
                            <span key={key} className={styles.detail}>
                              <MarketingIcon name={CAPABILITY_ICONS[key]} />
                              {label(`channels.catalog.capability.${key}`)}
                            </span>
                          ))}
                        </InfoHint>
                      </span>
                    )}
                    {setup && (
                      <ProviderSetup
                        key={setup.revision}
                        setup={setup}
                        name={name}
                        onChanged={reload}
                      />
                    )}
                  </li>
                );
              },
            )}
          </ul>
        ) : (
          <EmptyNote
            icon="plugin"
            title={label(
              filter === "available"
                ? "channels.catalog.emptyAvailable"
                : "channels.catalog.emptyConnected",
            )}
          />
        )}
      </Card>
    </section>
  );
});

function ProviderSetup({
  setup,
  name,
  onChanged,
}: {
  setup: ChannelSetup;
  name: string;
  onChanged: () => void;
}) {
  const { locale } = useI18n();
  const label = channelText[locale];
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <div className={styles.setup}>
      <Button
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setExpanded(!expanded)}
      >
        {label("channels.catalog.setup")}
        <span className="sr-only"> {name}</span>
      </Button>
      <div id={id} hidden={!expanded}>
        {expanded && (
          <Suspense fallback={<SectionLoading />}>
            {setup.render({
              workspaceKey: setup.workspaceKey,
              provider: setup.provider,
              revision: setup.revision,
              onChanged,
            })}
          </Suspense>
        )}
      </div>
    </div>
  );
}
