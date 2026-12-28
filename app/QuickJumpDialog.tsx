"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { ModalDialog } from "./ModalDialog";
import { MarketingIcon } from "./MarketingIcon";
import { useI18n } from "./I18nProvider";
import { prefetchTenantView } from "./view-prefetch";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  parseConversationPage,
  type Conversation,
} from "../lib/conversations-contract.ts";
import { Avatar } from "./design-system/kit";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import {
  buildQuickJumpCommands,
  filterQuickJumpCommands,
  type QuickJumpCommand,
  type QuickJumpCommandGroup,
  type QuickJumpNavigationEntry,
  type QuickJumpWorkspaceOption,
} from "./quick-jump-commands.ts";
import styles from "./QuickJumpDialog.module.css";

type ConversationItem = {
  id: string;
  group: "conversations";
  label: string;
  conversation: Conversation;
};
type QuickJumpItem = QuickJumpCommand | ConversationItem;

const GROUP_ORDER: readonly (QuickJumpCommandGroup | "conversations")[] = [
  "views",
  "sections",
  "triage",
  "conversations",
  "workspaces",
];

function initialsOf(name: string) {
  return name
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => [...word][0])
    .join("")
    .toLocaleUpperCase();
}

/** Conversations that match the typed words. A failed search leaves the pages usable. */
function useConversationMatches(
  execute: WorkspaceExecutor | undefined,
  query: string,
): readonly Conversation[] {
  const words = query.trim();
  const [matches, setMatches] = useState<{
    words: string;
    items: readonly Conversation[];
  }>({ words: "", items: [] });
  useEffect(() => {
    if (!execute || words.length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const page = parseConversationPage(
          await execute(
            "CONVERSATION_LIST",
            { view: "all", query: words, limit: 5 },
            controller.signal,
          ),
        );
        if (!controller.signal.aborted)
          setMatches({ words, items: page.items });
      } catch {
        if (!controller.signal.aborted) setMatches({ words, items: [] });
      }
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [execute, words]);
  return execute && matches.words === words ? matches.items : [];
}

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
  onPrefetch?: (view: string, tab?: string) => void;
  onSwitchWorkspace: (tenantId: string) => void;
  /** Both are needed to find conversations; leave them out for a role without the inbox. */
  execute?: WorkspaceExecutor;
  onOpenConversation?: (conversation: Conversation) => void;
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
  onPrefetch,
  onSwitchWorkspace,
  execute: runOperation,
  onOpenConversation,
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

  const conversations = useConversationMatches(
    onOpenConversation ? runOperation : undefined,
    query,
  );
  // One flat list in the order shown, so the arrow keys follow the screen.
  const filtered = useMemo(() => {
    const items: QuickJumpItem[] = [
      ...filterQuickJumpCommands(commands, query),
      ...conversations.map((conversation) => ({
        id: `conversation:${conversation.kind}:${conversation.id}`,
        group: "conversations" as const,
        label: conversation.name,
        conversation,
      })),
    ];
    return GROUP_ORDER.flatMap((group) =>
      items.filter((item) => item.group === group),
    );
  }, [commands, conversations, query]);

  const safeActiveIndex = filtered.length
    ? Math.min(activeIndex, filtered.length - 1)
    : -1;
  const activeCommand =
    safeActiveIndex >= 0 ? filtered[safeActiveIndex] : undefined;

  const grouped = useMemo(() => {
    const entries: Array<{
      group: QuickJumpItem["group"];
      items: Array<{ command: QuickJumpItem; index: number }>;
    }> = [];
    const indexByGroup = new Map<
      QuickJumpItem["group"],
      Array<{ command: QuickJumpItem; index: number }>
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

  const prefetchCommand = useCallback(
    (command: QuickJumpItem) => {
      if (command.group === "conversations") {
        prefetchTenantView("inbox");
        onPrefetch?.("inbox");
        return;
      }
      if (command.action.type === "navigate") {
        const tab = command.group === "sections" ? command.tab : undefined;
        prefetchTenantView(command.action.view, tab);
        onPrefetch?.(command.action.view, tab);
      }
    },
    [onPrefetch],
  );

  useEffect(() => {
    if (!activeCommand) return;
    prefetchCommand(activeCommand);
    if (typeof document === "undefined") return;
    document
      .getElementById(quickJumpOptionId(baseId, activeCommand.id))
      ?.scrollIntoView({ block: "nearest" });
  }, [activeCommand, baseId, prefetchCommand]);

  const execute = (command: QuickJumpItem) => {
    close();
    if (command.group === "conversations") {
      onOpenConversation?.(command.conversation);
      return;
    }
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
        <h2 id={titleId} className="wx-visually-hidden">
          {t("tenant.quickJump.title")}
        </h2>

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
            placeholder={t(
              onOpenConversation
                ? "tenant.quickJump.placeholder"
                : "tenant.quickJump.placeholderPages",
            )}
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
          <button
            type="button"
            className={styles.close}
            aria-label={t("tenant.quickJump.closeLabel")}
            onClick={close}
          >
            <MarketingIcon name="close" />
          </button>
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
                          onMouseEnter={() => prefetchCommand(command)}
                          onFocus={() => prefetchCommand(command)}
                          onTouchStart={() => prefetchCommand(command)}
                          onMouseMove={(event) => {
                            // A list opening under a resting pointer keeps the first result chosen.
                            if (event.movementX || event.movementY)
                              setActiveIndex(index);
                          }}
                          onClick={() => execute(command)}
                        >
                          {command.group === "conversations" ? (
                            <Avatar
                              name={command.label}
                              initials={initialsOf(command.label)}
                            />
                          ) : (
                            <span className={styles.mark} aria-hidden="true">
                              <MarketingIcon name={command.icon} />
                            </span>
                          )}
                          <span className={styles.text}>
                            <b>
                              {command.group === "conversations" ||
                              command.isolatedLabel ? (
                                <bdi dir="auto">{command.label}</bdi>
                              ) : (
                                command.label
                              )}
                            </b>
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
                                <MarketingIcon name="chevronend" />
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
      </div>
    </ModalDialog>
  );
}
