import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { ConversationTagsResult, TagRow } from "../../lib/tags-contract";
import { Tag, hueFor } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { listAll } from "../settings/setup-records";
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
  return (
    <TagField
      canEdit={canEdit}
      disabled={disabled}
      execute={execute}
      locked={saver.status === "unknown"}
      onChange={(next) => void saver.save(context, { tags: next })}
      tags={shown}
    >
      <SaveNotice
        onCheck={() => saver.check(context, canEdit)}
        status={saver.status}
      />
    </TagField>
  );
}

/** The tags of a conversation or a group, with the picker that changes them. */
export function TagField({
  canEdit,
  children,
  disabled,
  execute,
  lead,
  locked = false,
  onChange,
  tags,
}: {
  canEdit: boolean;
  children?: ReactNode;
  disabled: boolean;
  execute: WorkspaceExecutor;
  /** A fact that stands before the tags. */
  lead?: ReactNode;
  /** The picker stays readable, but nothing can be chosen. */
  locked?: boolean;
  onChange: (tags: string[]) => void;
  tags: readonly string[];
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pickerId = useId();
  const close = useCallback(() => {
    setOpen(false);
    trigger.current?.focus();
  }, []);

  if (!canEdit && !tags.length && !lead) return null;
  return (
    <section aria-label={t("details.tags")} className={styles.tags}>
      <div className={styles.tagLine}>
        {lead}
        {tags.map((name) => (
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
          disabled={disabled || locked}
          execute={execute}
          id={pickerId}
          onToggle={(name) =>
            onChange(
              tags.includes(name)
                ? tags.filter((tag) => tag !== name)
                : [...tags, name],
            )
          }
          selected={tags}
        />
      ) : null}
      {children}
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
        const items = await listAll<TagRow>(execute, "TAG_LIST", {
          limit: 500,
          signal: controller.signal,
        });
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
      // Searching must not send a form around the picker.
      if (event.key === "Enter") event.preventDefault();
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    element?.addEventListener("keydown", escape);
    return () => element?.removeEventListener("keydown", escape);
  }, [close]);

  const wanted = query.trim().toLocaleLowerCase(locale);
  // A tag that is no longer in the catalog stays listed while it is selected, so it can be removed.
  const missing = selected.filter(
    (name) => !rows?.some((row) => row.name === name),
  );
  const matches = rows
    ? [...missing, ...rows.map((row) => row.name)].filter((name) =>
        name.toLocaleLowerCase(locale).includes(wanted),
      )
    : null;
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
          {matches.map((name) => (
            <li key={name}>
              <label>
                <input
                  checked={selected.includes(name)}
                  disabled={disabled}
                  onChange={() => onToggle(name)}
                  type="checkbox"
                />
                <Tag hue={hueFor(name)}>{name}</Tag>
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
