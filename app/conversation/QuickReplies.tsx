"use client";

import { useEffect, useState } from "react";
import type { SavedReplyRow } from "../../lib/saved-replies-contract";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import styles from "./Conversation.module.css";
import { fillSavedReply, type ReplyValues } from "./reply-text";

/** The first saved replies of the team. A press puts the text in the field; it never sends. */
export function QuickReplies({
  disabled,
  execute,
  onPick,
  teamId,
  values,
}: {
  disabled: boolean;
  execute: WorkspaceExecutor;
  onPick: (text: string) => void;
  teamId: string;
  values: ReplyValues;
}) {
  const { t } = useI18n();
  const [rows, setRows] = useState<SavedReplyRow[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    void execute<{ items: SavedReplyRow[] }>(
      "SAVED_REPLY_LIST",
      { team_id: teamId, limit: 3 },
      controller.signal,
    ).then(
      (page) => {
        if (!controller.signal.aborted) setRows(page.items.slice(0, 3));
      },
      () => {
        // Without saved replies the row stays away; the reply field still works.
        if (!controller.signal.aborted) setRows([]);
      },
    );
    return () => controller.abort();
  }, [execute, teamId]);
  const ready = rows.flatMap((row) => {
    const text = fillSavedReply(row.body, values);
    return text ? [{ id: row.id, name: row.name, text }] : [];
  });
  if (!ready.length) return null;
  return (
    <div
      aria-label={t("conversation.savedReplies")}
      className={styles.quick}
      role="group"
    >
      {ready.map((row) => (
        <button
          disabled={disabled}
          key={row.id}
          onClick={() => onPick(row.text)}
          title={row.text}
          type="button"
        >
          <MarketingIcon name="bolt" />
          <bdi dir="auto">{row.name}</bdi>
        </button>
      ))}
    </div>
  );
}
