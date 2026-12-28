"use client";

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { Conversation } from "../lib/conversations-contract";
import { ConversationList } from "./conversation/ConversationList";
import { notifyConversationsChanged } from "./conversation/conversations-changed";
import { UnconfirmedConversationNotice } from "./conversation/UnconfirmedConversationNotice";
import { useI18n } from "./I18nProvider";
import { Inbox } from "./Inbox";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { SectionLoading } from "./tenant-ui";
import styles from "./InboxWorkspace.module.css";

const GroupInbox = lazy(async () => ({
  default: (await import("./GroupInbox")).GroupInbox,
}));
const SearchPage = lazy(async () => ({
  default: (await import("./conversation/SearchPage")).SearchPage,
}));
const NewConversation = lazy(async () => ({
  default: (await import("./conversation/NewConversation")).NewConversation,
}));

export function InboxWorkspace({
  mode,
  selectedGroup,
  selectedMessage = null,
  selectedTicket,
  selectGroup,
  selectTicket,
  mutationHeaders,
  canWrite,
  scope,
  recoveryScope,
  owner = false,
  signingOut = false,
  onOpenTeamAccess,
  onSearch,
  onSetUpGroup,
}: {
  mode: "tickets" | "groups" | "search";
  selectedGroup: string | null;
  selectedTicket: string | null;
  selectedMessage?: string | null;
  selectGroup: (id: string | null, messageId?: string) => void;
  selectTicket: (number: string | null) => void;
  mutationHeaders: Record<string, string>;
  canWrite: boolean;
  scope: string;
  recoveryScope: string;
  owner?: boolean;
  signingOut?: boolean;
  onOpenTeamAccess?: () => void;
  onSearch: () => void;
  onSetUpGroup?: (groupId: string) => void;
}) {
  const { t } = useI18n();
  const [chosen, setChosen] = useState<Conversation | null>(null);
  const [creating, setCreating] = useState(false);
  const searching = mode === "search";
  const group = mode === "groups" ? selectedGroup : null;
  const ticket =
    mode === "tickets" ? (selectedTicket?.replace(/^#/u, "") ?? null) : null;
  const selected = useMemo(() => ({ group, ticket }), [group, ticket]);
  // The group chat loads with the first group and then stays, because it holds unsent text.
  const [groupsOpened, setGroupsOpened] = useState(group !== null);
  if (group && !groupsOpened) setGroupsOpened(true);
  useEffect(() => {
    // It also warns before the tab closes on a send that was never confirmed.
    const timer = window.setTimeout(() => {
      try {
        const kept = sessionStorage.getItem(
          `wasalx:group-receipts:${recoveryScope}`,
        );
        if (kept && kept !== "[]") setGroupsOpened(true);
      } catch {
        // Without storage there is nothing to confirm.
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [recoveryScope]);
  const execute = useCallback<WorkspaceExecutor>(
    async <T,>(
      operation: string,
      input: Record<string, unknown>,
      signal?: AbortSignal,
    ) => {
      const response = await fetch("/api/inbox", {
        method: "POST",
        cache: "no-store",
        headers: { ...mutationHeaders, "content-type": "application/json" },
        body: JSON.stringify({ operation, input }),
        signal,
      });
      if (!response.ok) {
        const failure = (await response.json().catch(() => null)) as {
          code?: string;
        } | null;
        throw Object.assign(new Error("The conversation request failed"), {
          status: response.status,
          code: failure?.code,
        });
      }
      return response.json() as Promise<T>;
    },
    [mutationHeaders],
  );
  const open = (conversation: Conversation) => {
    if (conversation.kind === "group") {
      if (conversation.id !== group) selectGroup(conversation.id);
    } else if (
      conversation.ticket_number &&
      conversation.ticket_number !== ticket
    ) {
      setChosen(conversation);
      selectTicket(conversation.ticket_number);
    }
  };
  return (
    <>
      {searching ? (
        <Suspense fallback={<SectionLoading />}>
          <SearchPage
            execute={execute}
            onBack={() => selectTicket(null)}
            onOpen={(target) =>
              target.group
                ? selectGroup(target.group, target.message)
                : selectTicket(target.ticket ?? null)
            }
          />
        </Suspense>
      ) : null}
      {/* The conversations stay in place behind the search, so a draft is never lost. */}
      <section
        aria-label={t("inbox.title")}
        className={styles.workspace}
        data-selected={Boolean(group || ticket)}
        hidden={searching}
      >
        <ConversationList
          active={!searching}
          canWrite={canWrite}
          execute={execute}
          notice={
            canWrite ? (
              <UnconfirmedConversationNotice
                onReview={() => setCreating(true)}
                recoveryScope={recoveryScope}
              />
            ) : null
          }
          onNew={() => setCreating(true)}
          onOpen={open}
          onOpenTeamAccess={onOpenTeamAccess}
          onSearch={onSearch}
          owner={owner}
          scope={scope}
          selected={selected}
        />
        <div
          className={styles.pane}
          data-phone-immersive={group || ticket ? "true" : undefined}
        >
          <div hidden={Boolean(group)}>
            <Inbox
              mutationHeaders={mutationHeaders}
              targetTicketNumber={selectedTicket}
              ticketId={
                ticket && chosen?.ticket_number === ticket ? chosen.id : null
              }
              ticketName={
                ticket && chosen?.ticket_number === ticket ? chosen.name : null
              }
              selectTicket={selectTicket}
              canWrite={canWrite}
              scope={scope}
              recoveryScope={recoveryScope}
              active={!group && !searching}
              isOwner={owner}
              signingOut={signingOut}
              onOpenTeamAccess={onOpenTeamAccess}
              selectSource={(source) =>
                selectGroup(source.group_id, source.message_id)
              }
            />
          </div>
          <div hidden={!group}>
            {groupsOpened ? (
              <Suspense fallback={<SectionLoading />}>
                <GroupInbox
                  selectedGroup={selectedGroup}
                  selectedMessage={selectedMessage}
                  selectGroup={(id) =>
                    id ? selectGroup(id) : selectTicket(null)
                  }
                  selectTicket={(number) => selectTicket(number)}
                  mutationHeaders={mutationHeaders}
                  canWrite={canWrite}
                  scope={scope}
                  recoveryScope={recoveryScope}
                  active={Boolean(group)}
                  isOwner={owner}
                  onSetUpGroup={onSetUpGroup}
                />
              </Suspense>
            ) : null}
          </div>
        </div>
        {creating ? (
          <Suspense fallback={null}>
            <NewConversation
              canWrite={canWrite}
              execute={execute}
              mutationHeaders={mutationHeaders}
              onClose={() => setCreating(false)}
              onOpened={(number) => {
                setCreating(false);
                selectTicket(number);
                notifyConversationsChanged();
              }}
              recoveryScope={recoveryScope}
            />
          </Suspense>
        ) : null}
      </section>
    </>
  );
}
