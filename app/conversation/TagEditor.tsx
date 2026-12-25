import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ConversationTagsResult,
  TagList,
  TagRow,
} from "../../lib/tags-contract";
import { Tag, hueFor } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { refused } from "./conversation-save";
import { SaveNotice } from "./SaveNotice";
import { useConversationSave } from "./use-conversation-save";
import styles from "./ConversationDetails.module.css";

type TagsInput = { tags: string[] };

export function TagEditor({
  canEdit,
  disabled,
  execute,
  onChanged,
  recoveryScope,
  tags,
  ticketId,
  updatedAt,
}: {
  canEdit: boolean;
  disabled: boolean;
  execute: WorkspaceExecutor;
  onChanged: () => void;
  recoveryScope?: string;
  tags: readonly string[];
  ticketId: string;
  updatedAt: string;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pickerId = useId();
  const saver = useConversationSave<TagsInput, ConversationTagsResult>({
    operation: "CONVERSATION_TAGS_SAVE",
    ticketId,
    recoveryScope,
    merge: (_, later) => later,
  });
  const confirmed = saver.confirmed?.result;
  // The answer of a save is newer than a conversation that was loaded before it.
  const shown =
    saver.pending?.tags ??
    (confirmed && updatedAt < confirmed.updated_at ? confirmed.tags : tags);
  const context = { execute, onSaved: onChanged };
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  if (!canEdit && !shown.length) return null;
  return (
    <section aria-label={t("details.tags")} className={styles.tags}>
      <div className={styles.tagLine}>
        {shown.map((name) => (
          <Tag hue={hueFor(name)} key={name}>
            {name}
          </Tag>
        ))}
        {canEdit ? (
          <button
            aria-controls={open ? pickerId : undefined}
            aria-expanded={open}
            aria-label={t("details.editTags")}
            className={styles.addTag}
            disabled={disabled}
            onClick={() => (open ? close() : setOpen(true))}
            ref={trigger}
            title={t("details.editTags")}
            type="button"
          >
            <MarketingIcon name="plus" />
          </button>
        ) : null}
      </div>
      {canEdit && open ? (
        <TagPicker
          close={close}
          disabled={disabled || saver.status === "unknown"}
          execute={execute}
          id={pickerId}
          onToggle={(name) =>
            void saver.save(context, {
              tags: shown.includes(name)
                ? shown.filter((tag) => tag !== name)
                : [...shown, name],
            })
          }
          selected={shown}
        />
      ) : null}
      <SaveNotice
        onCheck={() => saver.check(context, canEdit)}
        status={saver.status}
      />
    </section>
  );
}

function TagPicker({
  close,
  disabled,
  execute,
  id,
  onToggle,
  selected,
}: {
  close: () => void;
  disabled: boolean;
  execute: WorkspaceExecutor;
  id: string;
  onToggle: (name: string) => void;
  selected: readonly string[];
}) {
  const { locale, t } = useI18n();
  const [rows, setRows] = useState<TagRow[] | null>(null);
  const [problem, setProblem] = useState<"unavailable" | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const items: TagRow[] = [];
        let cursor: string | null = null;
        do {
          const page: TagList = await execute<TagList>(
            "TAG_LIST",
            { limit: 500, ...(cursor ? { cursor } : {}) },
            controller.signal,
          );
          items.push(...page.items);
          cursor = page.next_cursor;
        } while (cursor && !controller.signal.aborted);
        if (controller.signal.aborted) return;
        setRows(items);
        setProblem(null);
      } catch (cause) {
        if (!controller.signal.aborted)
          setProblem(refused(cause) ? "unavailable" : "failed");
      }
    })();
    return () => controller.abort();
  }, [attempt, execute]);

  useEffect(() => {
    search.current?.focus();
    const element = root.current;
    // Listens on the element itself, so Escape closes the picker before the dialog around it.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    element?.addEventListener("keydown", escape);
    return () => element?.removeEventListener("keydown", escape);
  }, [close]);

  const wanted = query.trim().toLocaleLowerCase(locale);
  const matches = rows?.filter((row) =>
    row.name.toLocaleLowerCase(locale).includes(wanted),
  );
  return (
    <div className={styles.picker} id={id} ref={root}>
      <input
        aria-label={t("details.findTag")}
        className={styles.search}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t("details.findTag")}
        ref={search}
        type="search"
        value={query}
      />
      {problem ? (
        <p className={styles.notice} role="alert">
          {problem === "failed"
            ? t("details.tagsFailed")
            : t("details.tagsUnavailable")}
          {problem === "failed" ? (
            <button onClick={() => setAttempt(attempt + 1)} type="button">
              {t("details.tryAgain")}
            </button>
          ) : null}
        </p>
      ) : !matches ? (
        <p className={styles.hint} role="status">
          {t("details.loading")}
        </p>
      ) : matches.length ? (
        <ul>
          {matches.map((row) => (
            <li key={row.id}>
              <label>
                <input
                  checked={selected.includes(row.name)}
                  disabled={disabled}
                  onChange={() => onToggle(row.name)}
                  type="checkbox"
                />
                <Tag hue={hueFor(row.name)}>{row.name}</Tag>
              </label>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.hint} role="status">
          {rows?.length ? t("details.noTagFound") : t("details.noTags")}
        </p>
      )}
    </div>
  );
}
