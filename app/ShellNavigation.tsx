"use client";

import { memo, type MouseEvent, type ReactNode } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import {
  type PlaceId,
  type SettingsSectionId,
  type visiblePlaces,
  type visibleSettingsGroups,
} from "./places.ts";
import type { TenantViewId } from "./quick-jump-access.ts";
import type { NavigationTarget } from "./dashboard-data";
import { prefetchTenantView } from "./view-prefetch";
import { formatNumber } from "../lib/i18n/format.ts";
import { pluralCategory } from "../lib/i18n/translate.ts";
import styles from "./Shell.module.css";

type Places = ReturnType<typeof visiblePlaces>;
type Navigate = (view: string, target?: NavigationTarget) => void;
type Prefetch = (view: TenantViewId, tab?: string) => void;

/** A plain link that navigates in place; a modified click opens it as usual. */
function ViewLink({
  view,
  tab,
  navigate,
  onPrefetch,
  children,
  ...props
}: {
  view: TenantViewId;
  tab?: string;
  navigate: Navigate;
  onPrefetch?: Prefetch;
  children: ReactNode;
  className?: string;
  title?: string;
  "aria-current"?: "page";
  "aria-label"?: string;
}) {
  const query = new URLSearchParams({ view, ...(tab ? { tab } : {}) });
  const warm = () => {
    prefetchTenantView(view, tab);
    onPrefetch?.(view, tab);
  };
  return (
    <a
      {...props}
      href={`/app?${query}`}
      onMouseEnter={warm}
      onFocus={warm}
      onTouchStart={warm}
      onClick={(event: MouseEvent) => {
        if (
          event.button !== 0 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          event.altKey
        )
          return;
        event.preventDefault();
        navigate(view, tab ? { tab } : {});
      }}
    >
      {children}
    </a>
  );
}

const COUNT_LABELS = {
  inbox: "shell.inboxWaiting",
  home: "shell.homeAttention",
  channels: "shell.channelsNeedAction",
} as const;

export const PlacesNavigation = memo(function PlacesNavigation({
  places,
  current,
  counts,
  navigate,
  onPrefetch,
}: {
  places: Places;
  current: PlaceId | null;
  counts: Partial<Record<PlaceId, number>>;
  navigate: Navigate;
  onPrefetch?: Prefetch;
}) {
  const { locale, t } = useI18n();
  return (
    <nav
      id="primary-navigation"
      className={styles.places}
      aria-label={t("tenant.navigation.primary")}
    >
      {places.map((place) => {
        const label = t(`shell.place.${place.id}`);
        const count = counts[place.id] ?? 0;
        const countLabel =
          count && place.id in COUNT_LABELS
            ? COUNT_LABELS[place.id as keyof typeof COUNT_LABELS]
            : null;
        return (
          <ViewLink
            key={place.id}
            view={place.views[0]!}
            navigate={navigate}
            onPrefetch={onPrefetch}
            aria-current={current === place.id ? "page" : undefined}
            aria-label={
              countLabel
                ? t(`${countLabel}.${pluralCategory(locale, count)}`, {
                    count: formatNumber(count, locale),
                  })
                : undefined
            }
          >
            <span className={styles.placeIcon}>
              <MarketingIcon name={place.icon} />
            </span>
            <span>{label}</span>
            {/* After the label, so the visible text reads as the name does. */}
            {countLabel ? " " : null}
            {countLabel ? (
              <em aria-hidden="true">
                {count > 99
                  ? `${formatNumber(99, locale)}+`
                  : formatNumber(count, locale)}
              </em>
            ) : null}
          </ViewLink>
        );
      })}
    </nav>
  );
});

/** The views of one place. */
export const SectionTabs = memo(function SectionTabs({
  views,
  current,
  navigate,
  onPrefetch,
}: {
  views: readonly TenantViewId[];
  current: string;
  navigate: Navigate;
  onPrefetch?: Prefetch;
}) {
  const { t } = useI18n();
  return (
    <nav className={styles.tabs} aria-label={t("shell.sections")}>
      {views.map((view) => (
        <ViewLink
          key={view}
          view={view}
          navigate={navigate}
          onPrefetch={onPrefetch}
          aria-current={current === view ? "page" : undefined}
        >
          {t(`shell.view.${view as SectionViewId}`)}
        </ViewLink>
      ))}
    </nav>
  );
});

export type SectionViewId = Exclude<
  TenantViewId,
  "inbox" | "team" | "support" | "audit" | "settings" | "releases"
>;

/** Beside the section on wide screens; on phones a list that opens the section. */
export const SettingsNavigation = memo(function SettingsNavigation({
  groups,
  current,
  navigate,
  onPrefetch,
  account,
}: {
  groups: ReturnType<typeof visibleSettingsGroups>;
  current: SettingsSectionId;
  navigate: Navigate;
  onPrefetch?: Prefetch;
  /** The person's own row, shown above the phone list. */
  account: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <nav className={styles.settings} aria-label={t("shell.place.settings")}>
      <span className={styles.settingsTitle} aria-hidden="true">
        {t("shell.place.settings")}
      </span>
      {account}
      {groups.map((group) => (
        <div
          key={group.id}
          role="group"
          aria-labelledby={`settings-group-${group.id}`}
        >
          <span
            id={`settings-group-${group.id}`}
            className={styles.settingsGroup}
          >
            {t(`shell.settingsGroup.${group.id}`)}
          </span>
          <div className={styles.settingsLinks}>
            {group.sections.map((section) => (
              <ViewLink
                key={section.id}
                view={section.view}
                tab={
                  section.tab ??
                  (section.id === "general" ? "general" : undefined)
                }
                navigate={navigate}
                onPrefetch={onPrefetch}
                aria-current={current === section.id ? "page" : undefined}
              >
                <MarketingIcon name={section.icon} />
                <span>{t(`shell.settings.${section.id}`)}</span>
                <span className={styles.settingsChevron} aria-hidden="true">
                  <MarketingIcon name="chevronend" />
                </span>
              </ViewLink>
            ))}
          </div>
        </div>
      ))}
    </nav>
  );
});
