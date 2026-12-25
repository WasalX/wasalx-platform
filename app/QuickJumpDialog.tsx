"use client";

import { useEffect, useId, useMemo, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { MarketingIcon } from "./MarketingIcon";
import { useI18n } from "./I18nProvider";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  buildQuickJumpCommands,
  filterQuickJumpCommands,
  type QuickJumpCommand,
  type QuickJumpCommandGroup,
  type QuickJumpNavigationEntry,
  type QuickJumpWorkspaceOption,
} from "./quick-jump-commands.ts";
import styles from "./QuickJumpDialog.module.css";

const GROUP_ORDER: readonly QuickJumpCommandGroup[] = [
  "views",
  "sections",
  "triage",
  "workspaces",
];

function quickJumpOptionId(baseId: string, commandId: string) {
  return `${baseId}-opt-${commandId}`;
}

type QuickJumpDialogProps = {
  role: string;
  isPrivateDemo: boolean;
  currentView: string;
  navigation: ReadonlyArray<QuickJumpNavigationEntry>;
  workspaces: ReadonlyArray<QuickJumpWorkspaceOption>;
  canSwitchWorkspace: boolean;
  attentionDeliveryCount: number;
  openReviewCount: number;
  onNavigate: (
    view: string,
    target?: { workspace?: "review"; tab?: string },
  ) => void;
  onSwitchWorkspace: (tenantId: string) => void;
  close: () => void;
};

export function QuickJumpDialog({
  role,
  isPrivateDemo,
  currentView,
  navigation,
  workspaces,
  canSwitchWorkspace,
  attentionDeliveryCount,
  openReviewCount,
  onNavigate,
  onSwitchWorkspace,
  close,
}: QuickJumpDialogProps) {
  const { t, locale } = useI18n();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const listboxId = `${baseId}-listbox`;
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);

  const commands = useMemo(
    () =>
      buildQuickJumpCommands({
        role,
        isPrivateDemo,
        currentView,
        navigation,
        workspaces,
        canSwitchWorkspace,
        attentionDeliveryCount,
        openReviewCount,
        t,
      }),
    [
      attentionDeliveryCount,
      canSwitchWorkspace,
      currentView,
      isPrivateDemo,
      navigation,
      openReviewCount,
      role,
      t,
      workspaces,
    ],
  );

  const filtered = useMemo(
    () => filterQuickJumpCommands(commands, query),
    [commands, query],
  );

  const safeActiveIndex = filtered.length
    ? Math.min(activeIndex, filtered.length - 1)
    : -1;
  const activeCommand =
    safeActiveIndex >= 0 ? filtered[safeActiveIndex] : undefined;

  const grouped = useMemo(() => {
    const entries: Array<{
      group: QuickJumpCommandGroup;
      items: Array<{ command: QuickJumpCommand; index: number }>;
    }> = [];
    const indexByGroup = new Map<
      QuickJumpCommandGroup,
      Array<{ command: QuickJumpCommand; index: number }>
    >();
    filtered.forEach((command, index) => {
      const bucket = indexByGroup.get(command.group) ?? [];
      bucket.push({ command, index });
      indexByGroup.set(command.group, bucket);
    });
    for (const group of GROUP_ORDER) {
      const items = indexByGroup.get(group);
      if (items?.length) entries.push({ group, items });
    }
    return entries;
  }, [filtered]);

  useEffect(() => {
    if (!activeCommand || typeof document === "undefined") return;
    document
      .getElementById(quickJumpOptionId(baseId, activeCommand.id))
      ?.scrollIntoView({ block: "nearest" });
  }, [activeCommand, baseId]);

  const execute = (command: QuickJumpCommand) => {
    close();
    if (command.action.type === "navigate") {
      onNavigate(
        command.action.view,
        "target" in command.action ? command.action.target : undefined,
      );
      return;
    }
    onSwitchWorkspace(command.action.tenantId);
  };

  return (
    <ModalDialog
      close={close}
      className={styles.backdrop}
      aria-labelledby={titleId}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <div className={styles.dialog}>
        <div className={styles.head}>
          <h2 id={titleId}>{t("tenant.quickJump.title")}</h2>
          <button
            type="button"
            className={styles.close}
            aria-label={t("tenant.quickJump.closeLabel")}
            onClick={close}
          >
            <MarketingIcon name="close" />
          </button>
        </div>

        <div className={styles.search}>
          <span className={styles.icon} aria-hidden="true">
            <MarketingIcon name="search" />
          </span>
          <input
            type="text"
            inputMode="search"
            className={styles.input}
            data-modal-initial-focus=""
            role="combobox"
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-expanded={filtered.length > 0}
            aria-controls={filtered.length > 0 ? listboxId : undefined}
            aria-activedescendant={
              activeCommand
                ? quickJumpOptionId(baseId, activeCommand.id)
                : undefined
            }
            aria-label={t("tenant.quickJump.searchLabel")}
            placeholder={t("tenant.quickJump.placeholder")}
            autoComplete="off"
            spellCheck={false}
            dir="auto"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (!filtered.length) return;
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setActiveIndex((current) => (current + 1) % filtered.length);
              } else if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex(
                  (current) =>
                    (current - 1 + filtered.length) % filtered.length,
                );
              } else if (event.key === "Home") {
                event.preventDefault();
                setActiveIndex(0);
              } else if (event.key === "End") {
                event.preventDefault();
                setActiveIndex(filtered.length - 1);
              } else if (event.key === "Enter" && activeCommand) {
                event.preventDefault();
                execute(activeCommand);
              }
            }}
          />
        </div>

        <div
          className="wx-visually-hidden"
          role="status"
          aria-live="polite"
          aria-atomic="true"
        >
          {filtered.length === 0
            ? t("tenant.quickJump.emptyTitle")
            : filtered.length === 1
              ? t("tenant.quickJump.resultsCountOne")
              : t("tenant.quickJump.resultsCount", {
                  count: formatNumber(filtered.length, locale),
                })}
        </div>

        <div className={styles.body}>
          {filtered.length ? (
            <div
              id={listboxId}
              className={styles.list}
              role="listbox"
              aria-label={t("tenant.quickJump.listLabel")}
            >
              {grouped.map(({ group, items }) => {
                const groupLabelId = `${baseId}-group-${group}`;
                return (
                  <div
                    key={group}
                    role="group"
                    aria-labelledby={groupLabelId}
                    className={styles.group}
                  >
                    <div
                      id={groupLabelId}
                      role="presentation"
                      className={styles.heading}
                    >
                      {t(`tenant.quickJump.group.${group}`)}
                    </div>
                    {items.map(({ command, index }) => {
                      const isActive = index === safeActiveIndex;
                      return (
                        <button
                          key={command.id}
                          id={quickJumpOptionId(baseId, command.id)}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={isActive}
                          className={styles.option}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseMove={(event) => {
                            // A list opening under a resting pointer keeps the first result chosen.
                            if (event.movementX || event.movementY) setActiveIndex(index);
                          }}
                          onClick={() => execute(command)}
                        >
                          <span className={styles.mark} aria-hidden="true">
                            <MarketingIcon name={command.icon} />
                          </span>
                          <span className={styles.text}>
                            <b>
                              {command.isolatedLabel ? (
                                <bdi dir="auto">{command.label}</bdi>
                              ) : (
                                command.label
                              )}
                            </b>
                            {command.description ? (
                              <small>{command.description}</small>
                            ) : null}
                          </span>
                          <span className={styles.meta}>
                            {command.group === "views" && command.current ? (
                              <span className={styles.badge}>
                                {t("tenant.quickJump.current")}
                              </span>
                            ) : command.group === "triage" &&
                              command.badgeCount ? (
                              <span className={styles.count}>
                                {formatNumber(command.badgeCount, locale)}
                              </span>
                            ) : (
                              <span
                                className="reading-arrow"
                                aria-hidden="true"
                              >
                                <MarketingIcon name="arrow" />
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className={styles.empty}>
              <strong>{t("tenant.quickJump.emptyTitle")}</strong>
              <p>{t("tenant.quickJump.emptyBody")}</p>
            </div>
          )}
        </div>

        <footer className={styles.footer} aria-hidden="true">
          <span>
            <kbd dir="ltr">↑↓</kbd> {t("tenant.quickJump.hint.navigate")}
          </span>
          <span>
            <kbd dir="ltr">↵</kbd> {t("tenant.quickJump.hint.select")}
          </span>
          <span>
            <kbd dir="ltr">Esc</kbd> {t("tenant.quickJump.hint.close")}
          </span>
        </footer>
      </div>
    </ModalDialog>
  );
}
