"use client";
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from "react";
import { formatInitials } from "../lib/i18n/format.ts";
import { readableTextOn } from "../packages/core/src/workspace-profile.ts";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";

export type WorkspaceOption = {
  id: string;
  name: string;
  slug: string;
  role: string;
  current: boolean;
};
export type MoreWorkspacesState =
  "idle" | "checking" | "loading" | "loaded" | "empty" | "failed";

function closeWorkspacePicker(event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "Escape") return;
  const details = event.currentTarget.closest("details");
  if (!details?.open) return;
  event.preventDefault();
  event.stopPropagation();
  details.open = false;
  details.querySelector("summary")?.focus();
}

/** The workspace's name and, for people with more than one, the list to switch. The shell owns the checks and the loading. */
export function WorkspaceSwitcher({
  tenant,
  loadState,
  moreState,
  workspaces,
  hasMore,
  signingOut,
  optionsRef,
  onRetry,
  onSwitch,
  onLoadMore,
}: {
  tenant: Record<string, unknown>;
  loadState: "loading" | "ready" | "failed";
  moreState: MoreWorkspacesState;
  workspaces: WorkspaceOption[];
  hasMore: boolean;
  signingOut: boolean;
  optionsRef: RefObject<HTMLDivElement | null>;
  onRetry: () => void;
  onSwitch: (id: string) => void;
  onLoadMore: (button: HTMLButtonElement) => void;
}) {
  const { t, locale } = useI18n();
  const color = String(tenant.accent ?? "");
  const avatarColor = /^#[0-9a-f]{6}$/iu.test(color)
    ? { backgroundColor: color, color: readableTextOn(color) }
    : undefined;
  const initialsFor = (name: string) => formatInitials(name, locale) || "W";
  const moreMessage = (
    {
      idle: null,
      checking: null,
      loading: "common.status.loading",
      loaded: "tenant.workspace.moreLoaded",
      empty: "tenant.workspace.noneAdded",
      failed: "tenant.workspace.moreFailed",
    } as const
  )[moreState];
  return (
    <div
      className="workspace-switcher"
      role="group"
      tabIndex={-1}
      aria-label={t("tenant.workspace.currentIsolated")}
      title={String(tenant.name)}
    >
      <span className="workspace-avatar" aria-hidden="true" style={avatarColor}>
        {initialsFor(String(tenant.name))}
      </span>
      <span className="workspace-identity">
        <b>{String(tenant.name)}</b>
        <small>
          {t("tenant.workspace.plan", {
            plan:
              tenant.plan === "Managed"
                ? t("tenant.workspace.planManaged")
                : tenant.plan === "Standard"
                  ? t("tenant.workspace.planStandard")
                  : String(tenant.plan),
          })}
        </small>
      </span>
      {loadState === "failed" ? (
        <span className="workspace-load-error" role="alert">
          <small>{t("tenant.workspace.loadFailed")}</small>
          <button
            type="button"
            className="text-button"
            onClick={() => onRetry()}
          >
            {t("common.actions.retry")}
          </button>
        </span>
      ) : workspaces.length > 1 || hasMore || moreState === "empty" ? (
        <details className="workspace-select">
          <summary
            aria-label={t("tenant.workspace.switch")}
            title={t("tenant.workspace.switch")}
            onKeyDown={closeWorkspacePicker}
          >
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 8 4 4 4-4" />
            </svg>
          </summary>
          <div className="workspace-options" ref={optionsRef}>
            {workspaces.map((workspace) => (
              <button
                key={workspace.id}
                type="button"
                aria-label={workspace.name}
                aria-current={workspace.current ? "true" : undefined}
                disabled={workspace.current}
                aria-disabled={
                  workspace.current || moreState === "checking" || signingOut
                }
                onKeyDown={closeWorkspacePicker}
                onClick={() => onSwitch(workspace.id)}
              >
                <span className="workspace-option-avatar" aria-hidden="true">
                  {initialsFor(workspace.name)}
                </span>
                <b>
                  <bdi dir="auto">{workspace.name}</bdi>
                </b>
                {workspace.current ? (
                  <span className="workspace-option-check" aria-hidden="true">
                    ✓
                  </span>
                ) : null}
              </button>
            ))}
            {hasMore ? (
              <button
                type="button"
                aria-disabled={
                  moreState === "loading" ||
                  moreState === "checking" ||
                  signingOut
                }
                onKeyDown={closeWorkspacePicker}
                onClick={(event) => onLoadMore(event.currentTarget)}
              >
                {t("tenant.workspace.loadMore")}
              </button>
            ) : null}
            <small role="status">{moreMessage ? t(moreMessage) : ""}</small>
          </div>
        </details>
      ) : loadState === "ready" ? (
        <span className="workspace-current">
          <MarketingIcon name="check" />
          {t("tenant.workspace.current")}
        </span>
      ) : null}
    </div>
  );
}
