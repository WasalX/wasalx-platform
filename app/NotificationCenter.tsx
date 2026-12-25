"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  attentionItems,
  attentionTotal,
  type AttentionItem,
  type DashboardData,
  type NavigationTarget,
} from "./dashboard-data";

const NotificationPanel = lazy(async () => ({
  default: (await import("./NotificationPanel")).NotificationPanel,
}));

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

  useEffect(() => {
    if (!open) return;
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
        <Suspense fallback={null}>
          <NotificationPanel
            items={items}
            onClose={() => close(true)}
            onOpen={openItem}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
