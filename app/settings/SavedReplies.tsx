"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  checkReply,
  cleanShortcut,
  teamChoice,
  type ReplyForm,
  type SetupProblems,
} from "../../lib/conversation-setup.ts";
import {
  savedReplyPlaceholders,
  type SavedReplyList,
  type SavedReplyRow,
} from "../../lib/saved-replies-contract.ts";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { Button } from "../design-system/primitives";
import { Card, EmptyNote, IconButton, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import { PageActions } from "../PageActions";
import {
  ConflictNotice,
  DeleteConfirmation,
  EditorActions,
  focusFirstProblem,
  MessagePreview,
  readConflict,
  SetupContent,
  SetupField,
  SetupStatus,
  SetupSwitch,
  TeamPicker,
  useTeamNames,
  type SetupConflict,
} from "./conversation-setup-ui";
import {
  useConversationSetup,
  useSetupLoad,
  useSetupTeams,
  type ConversationSetup,
  type Loaded,
  type SetupTeam,
} from "./use-conversation-setup";
import type { SetupScreenProps } from "./workspace-executor";
import styles from "./ConversationSetup.module.css";

type Editing = { row: SavedReplyRow | null };

export function SavedReplies({ execute, recoveryScope }: SetupScreenProps) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<Editing | null>(null);
  const [extended, setExtended] = useState(false);
  const [adding, setAdding] = useState<"idle" | "busy" | "failed">("idle");
  const teams = useSetupTeams(execute);
  const teamNames = useTeamNames(teams.data);
  const page = useCallback(
    (cursor?: string, signal?: AbortSignal) =>
      execute<SavedReplyList>(
        "SAVED_REPLY_LIST",
        {
          limit: 100,
          ...(query ? { query } : {}),
          ...(cursor ? { cursor } : {}),
        },
        signal,
      ),
    [execute, query],
  );
  const list = useSetupLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const first = await page(undefined, signal);
        setExtended(false);
        setAdding("idle");
        return first;
      },
      [page],
    ),
    editing === null && !extended,
  );
  const setup = useConversationSetup({
    area: "replies",
    execute,
    onApplied: () => {
      setEditing(null);
      void list.reload();
    },
    recoveryScope,
  });

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [search]);

  const more = async (cursor: string) => {
    const from = list.data;
    setAdding("busy");
    try {
      const next = await page(cursor);
      setExtended(true);
      list.update((current) =>
        // A reload or a new search in the meantime starts a new list.
        current === from
          ? { ...next, items: [...current.items, ...next.items] }
          : current,
      );
      setAdding("idle");
    } catch {
      setAdding("failed");
    }
  };
  const readAll = async () => {
    const rows: SavedReplyRow[] = [];
    let cursor: string | null = null;
    let pages = 0;
    try {
      do {
        const next: SavedReplyList = await execute("SAVED_REPLY_LIST", {
          limit: 200,
          ...(cursor ? { cursor } : {}),
        });
        rows.push(...next.items);
        cursor = next.next_cursor;
      } while (cursor && ++pages < 50);
      return cursor ? null : rows;
    } catch {
      return null;
    }
  };
  const open = (row: SavedReplyRow | null) => {
    setup.dismiss();
    setEditing({ row });
  };
  const manage = list.data?.can_manage === true;
  const create = (
    <Button onClick={() => open(null)} variant="primary">
      <span className={styles.withIcon}>
        <MarketingIcon name="plus" />
        {t("conversationSetup.replies.new")}
      </span>
    </Button>
  );

  return (
    <div className={styles.screen}>
      {manage ? <PageActions>{create}</PageActions> : null}
      {editing ? null : <SetupStatus setup={setup} tab="replies" />}
      <label className={styles.search}>
        <MarketingIcon name="search" />
        <input
          aria-label={t("conversationSetup.replies.search")}
          maxLength={160}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={t("conversationSetup.replies.search")}
          type="search"
          value={search}
        />
      </label>
      <SetupContent source={list}>
        {(data) =>
          data.items.length ? (
            <Card className={styles.replies} flush>
              <div aria-hidden="true" className={styles.replyHead}>
                <span>{t("conversationSetup.replies.reply")}</span>
                <span>{t("conversationSetup.replies.text")}</span>
                <span>{t("conversationSetup.replies.shortcut")}</span>
                <span>{t("conversationSetup.replies.team")}</span>
              </div>
              <ul>
                {data.items.map((row) => (
                  <li
                    className={styles.reply}
                    data-opens={manage || undefined}
                    key={row.id}
                  >
                    <span className={styles.replyName}>
                      {manage ? (
                        <button onClick={() => open(row)} type="button">
                          <bdi>{row.name}</bdi>
                        </button>
                      ) : (
                        <b>
                          <bdi>{row.name}</bdi>
                        </b>
                      )}
                      {row.active ? null : (
                        <Tag filled>{t("conversationSetup.off")}</Tag>
                      )}
                    </span>
                    <span className={styles.replyText}>
                      <bdi>{row.body}</bdi>
                    </span>
                    <span className={styles.replyShortcut}>
                      {row.shortcut ? <bdi>/{row.shortcut}</bdi> : null}
                    </span>
                    <bdi className={styles.replyTeam}>
                      {teamNames(row.team_ids)}
                    </bdi>
                  </li>
                ))}
              </ul>
            </Card>
          ) : (
            <Card>
              <EmptyNote
                icon={query ? "search" : "message"}
                title={t(
                  query
                    ? "conversationSetup.replies.noMatch"
                    : "conversationSetup.replies.empty",
                )}
              />
            </Card>
          )
        }
      </SetupContent>
      {adding === "failed" ? (
        <p className={styles.status} data-tone="danger" role="alert">
          {t("conversationSetup.load.stale")}
        </p>
      ) : null}
      {list.data?.next_cursor ? (
        <Button
          className={styles.more}
          loading={adding === "busy"}
          onClick={() => void more(list.data!.next_cursor!)}
        >
          {t("conversationSetup.more")}
        </Button>
      ) : null}
      {editing && manage ? (
        <ReplyEditor
          key={editing.row?.id ?? "new"}
          onClose={() => {
            setEditing(null);
          }}
          readAll={readAll}
          row={editing.row}
          setup={setup}
          teams={teams}
        />
      ) : null}
    </div>
  );
}

const replyForm = (row: SavedReplyRow | null): ReplyForm => ({
  name: row?.name ?? "",
  shortcut: row?.shortcut ?? "",
  body: row?.body ?? "",
  language: row?.language ?? null,
  teams: teamChoice(row?.team_ids ?? []),
  active: row?.active ?? true,
});

function ReplyEditor({
  onClose,
  readAll,
  row,
  setup,
  teams,
}: {
  onClose: () => void;
  readAll: () => Promise<SavedReplyRow[] | null>;
  row: SavedReplyRow | null;
  setup: ConversationSetup;
  teams: Loaded<SetupTeam[]>;
}) {
  const { t } = useI18n();
  const [base, setBase] = useState(row);
  const [form, setForm] = useState(() => replyForm(row));
  const [problems, setProblems] = useState<SetupProblems>({});
  const [checked, setChecked] = useState(false);
  const [conflict, setConflict] = useState<SetupConflict<SavedReplyRow> | null>(
    null,
  );
  const [reading, setReading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const formElement = useRef<HTMLFormElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(replyForm(base));
  const guard = useDialogCloseGuard(
    onClose,
    setup.busy,
    dirty,
    JSON.stringify(form),
  );

  const change = (part: Partial<ReplyForm>) => {
    const next = { ...form, ...part };
    setForm(next);
    if (checked) setProblems(checkReply(next));
  };
  const insert = (token: string) => {
    const field = text.current;
    const start = field?.selectionStart ?? form.body.length;
    const end = field?.selectionEnd ?? start;
    change({ body: form.body.slice(0, start) + token + form.body.slice(end) });
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(start + token.length, start + token.length);
    });
  };
  const settleConflict = async () => {
    setReading(true);
    const next = await readConflict(base, readAll);
    setReading(false);
    setConflict(next);
    return next;
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const { teams: chosen, ...draft } = {
      ...form,
      name: form.name.trim(),
      shortcut: cleanShortcut(form.shortcut),
    };
    const found = checkReply({ ...draft, teams: chosen });
    setChecked(true);
    setProblems(found);
    if (Object.keys(found).length) {
      focusFirstProblem(formElement.current);
      return;
    }
    setConflict(null);
    const input = { ...draft, team_ids: chosen ?? [] };
    const outcome = await setup.run(
      base ? "SAVED_REPLY_SAVE" : "SAVED_REPLY_CREATE",
      base
        ? { ...input, reply_id: base.id, expected_version: base.version }
        : input,
    );
    if (outcome === "conflict") await settleConflict();
  };
  const remove = async () => {
    if (!base) return;
    setDeleting(false);
    const outcome = await setup.run("SAVED_REPLY_DELETE", {
      reply_id: base.id,
      expected_version: base.version,
    });
    if (outcome === "conflict") await settleConflict();
  };
  const takeLatest = async (latest: SavedReplyRow | null) => {
    if (!latest) {
      await settleConflict();
      return;
    }
    setBase(latest);
    setForm(replyForm(latest));
    setProblems({});
    setConflict(null);
  };
  const locked = setup.blocked || reading || conflict?.kind === "gone";

  return (
    <ModalDialog
      aria-labelledby="saved-reply-title"
      className="modal-backdrop"
      close={guard.requestClose}
    >
      <form
        className={`modal ${styles.editor}`}
        data-unsaved={dirty || undefined}
        noValidate
        onSubmit={(event) => void save(event)}
        ref={formElement}
      >
        <header className={styles.editorHead}>
          <h2 id="saved-reply-title">
            {t(
              base
                ? "conversationSetup.replies.edit"
                : "conversationSetup.replies.new",
            )}
          </h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        {deleting ? (
          <DeleteConfirmation
            body={t("conversationSetup.replies.deleteBody")}
            cancel={() => setDeleting(false)}
            confirm={() => void remove()}
            title={t("conversationSetup.replies.deleteTitle")}
          />
        ) : null}
        <div className={styles.editorBody}>
          <SetupStatus setup={setup} tab="replies" />
          <ConflictNotice
            busy={reading}
            conflict={conflict}
            onKeep={(latest) => {
              setBase(latest);
              setConflict(null);
            }}
            onLatest={(latest) => void takeLatest(latest)}
          />
          <fieldset className={styles.fields} disabled={locked}>
            <SetupField
              label={t("conversationSetup.name")}
              problem={problems.name}
            >
              {(attributes) => (
                <input
                  {...attributes}
                  autoComplete="off"
                  data-modal-initial-focus
                  dir="auto"
                  onChange={(event) => change({ name: event.target.value })}
                  value={form.name}
                />
              )}
            </SetupField>
            <SetupField
              label={t("conversationSetup.replies.shortcut")}
              problem={problems.shortcut}
            >
              {(attributes) => (
                <span className={styles.shortcut}>
                  <i aria-hidden="true">/</i>
                  <input
                    {...attributes}
                    autoComplete="off"
                    onChange={(event) =>
                      change({ shortcut: cleanShortcut(event.target.value) })
                    }
                    value={form.shortcut}
                  />
                </span>
              )}
            </SetupField>
            <SetupField
              label={t("conversationSetup.replies.text")}
              problem={problems.body}
            >
              {(attributes) => (
                <textarea
                  {...attributes}
                  dir="auto"
                  onChange={(event) => change({ body: event.target.value })}
                  ref={text}
                  rows={5}
                  value={form.body}
                />
              )}
            </SetupField>
            <div
              aria-label={t("conversationSetup.insert")}
              className={styles.chips}
              role="group"
            >
              {savedReplyPlaceholders.map((token) => (
                <button key={token} onClick={() => insert(token)} type="button">
                  <MarketingIcon name="plus" />
                  {t(`conversationSetup.placeholder.${token.slice(1, -1)}`)}
                </button>
              ))}
            </div>
            <MessagePreview
              body={form.body}
              language={form.language ?? undefined}
            />
            <SetupField label={t("conversationSetup.replies.language")}>
              {(attributes) => (
                <select
                  {...attributes}
                  onChange={(event) =>
                    change({
                      language: (event.target.value ||
                        null) as ReplyForm["language"],
                    })
                  }
                  value={form.language ?? ""}
                >
                  <option value="">
                    {t("conversationSetup.language.any")}
                  </option>
                  <option value="en">
                    {t("conversationSetup.language.en")}
                  </option>
                  <option value="ar">
                    {t("conversationSetup.language.ar")}
                  </option>
                </select>
              )}
            </SetupField>
            <TeamPicker
              onChange={(value) => change({ teams: value })}
              problem={problems.teams}
              source={teams}
              value={form.teams}
            />
            <SetupSwitch
              checked={form.active}
              label={t("conversationSetup.on")}
              onChange={(active) => change({ active })}
            />
          </fieldset>
        </div>
        <EditorActions
          dirty={dirty}
          locked={locked || conflict?.kind === "changed"}
          onCancel={guard.requestClose}
          onDelete={base ? () => setDeleting(true) : undefined}
          setup={setup}
        />
      </form>
    </ModalDialog>
  );
}
