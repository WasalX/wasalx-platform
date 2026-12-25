"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  checkField,
  checkTagName,
  choiceLines,
  type SetupProblems,
} from "../../lib/conversation-setup.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import type {
  FieldDefinition,
  FieldList,
  FieldRow,
  FieldType,
  TagList,
  TagRow,
} from "../../lib/tags-contract.ts";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { Button } from "../design-system/primitives";
import {
  Card,
  EmptyNote,
  hueFor,
  IconButton,
  IconTile,
  Row,
  SectionHead,
  Tag,
} from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import { ModalDialog } from "../ModalDialog";
import {
  ConflictNotice,
  DeleteConfirmation,
  EditorActions,
  focusFirstProblem,
  readConflict,
  SetupContent,
  SetupField,
  SetupStatus,
  SetupSwitch,
  useProblemText,
  type SetupConflict,
} from "./conversation-setup-ui";
import {
  useConversationSetup,
  useSetupLoad,
  type ConversationSetup,
} from "./use-conversation-setup";
import type { SetupScreenProps } from "./workspace-executor";
import styles from "./ConversationSetup.module.css";

const fieldIcons = {
  text: "tag",
  choice: "list",
  date: "calendar",
} as const satisfies Record<FieldType, IconName>;

type Open =
  | { what: "newTag" }
  | { what: "tag"; row: TagRow }
  | { what: "field"; row: FieldRow | null };

export function TagsAndFields({ execute, recoveryScope }: SetupScreenProps) {
  const { locale, t } = useI18n();
  const [open, setOpen] = useState<Open | null>(null);
  const tags = useSetupLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const items: TagRow[] = [];
        let page: TagList;
        let cursor: string | null = null;
        let pages = 0;
        // Names must be unique, so the whole list is on screen.
        do {
          page = await execute<TagList>(
            "TAG_LIST",
            { limit: 500, ...(cursor ? { cursor } : {}) },
            signal,
          );
          items.push(...page.items);
          cursor = page.next_cursor;
        } while (cursor && ++pages < 50);
        return { items, can_manage: page.can_manage };
      },
      [execute],
    ),
    open === null,
  );
  const fields = useSetupLoad(
    useCallback(
      (signal: AbortSignal) => execute<FieldList>("FIELD_LIST", {}, signal),
      [execute],
    ),
    open === null,
  );
  const [added, setAdded] = useState(0);
  const setup = useConversationSetup({
    area: "tags",
    execute,
    onApplied: (kind) => {
      // Adding stays open: people usually add several tags in a row.
      if (kind === "TAG_CREATE") setAdded((count) => count + 1);
      else setOpen(null);
      void (kind.startsWith("TAG_") ? tags : fields).reload();
    },
    recoveryScope,
  });
  const show = (next: Open) => {
    setup.dismiss();
    setOpen(next);
  };
  const dialog = open?.what === "tag" || open?.what === "field";

  return (
    <div className={styles.screen}>
      {dialog ? null : <SetupStatus setup={setup} tab="tags" />}
      <Card aria-labelledby="setup-tags">
        <SectionHead
          action={
            tags.data?.can_manage && open?.what !== "newTag" ? (
              <AddButton onClick={() => show({ what: "newTag" })}>
                {t("conversationSetup.tags.add")}
              </AddButton>
            ) : null
          }
          id="setup-tags"
          title={t("conversationSetup.tags.title")}
        />
        <SetupContent source={tags}>
          {(data) => (
            <>
              {open?.what === "newTag" && data.can_manage ? (
                <NewTag
                  key={added}
                  onClose={() => setOpen(null)}
                  setup={setup}
                  tags={data.items}
                />
              ) : null}
              {data.items.length ? (
                <ul className={styles.tags}>
                  {data.items.map((row) => {
                    const used = formatNumber(row.used, locale);
                    const chip = (
                      <>
                        <Tag hue={hueFor(row.name)}>{row.name}</Tag>
                        <span
                          aria-label={t("conversationSetup.tags.used", {
                            count: used,
                          })}
                          role="img"
                          title={t("conversationSetup.tags.used", {
                            count: used,
                          })}
                        >
                          {used}
                        </span>
                      </>
                    );
                    return (
                      <li key={row.id}>
                        {data.can_manage ? (
                          <button
                            onClick={() => show({ what: "tag", row })}
                            type="button"
                          >
                            {chip}
                          </button>
                        ) : (
                          <span>{chip}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : open?.what === "newTag" ? null : (
                <EmptyNote
                  icon="tag"
                  title={t("conversationSetup.tags.empty")}
                />
              )}
            </>
          )}
        </SetupContent>
      </Card>
      <Card aria-labelledby="setup-fields" className={styles.fieldCard}>
        <SectionHead
          action={
            fields.data?.can_manage ? (
              <AddButton onClick={() => show({ what: "field", row: null })}>
                {t("conversationSetup.fields.add")}
              </AddButton>
            ) : null
          }
          id="setup-fields"
          title={t("conversationSetup.fields.title")}
        />
        <SetupContent source={fields}>
          {(data) =>
            data.items.length ? (
              <div className={styles.fieldRows}>
                {data.items.map((row) => (
                  <Row
                    detail={
                      <>
                        {row.type === "choice"
                          ? t("conversationSetup.fields.choiceCount", {
                              count: formatNumber(row.choices.length, locale),
                            })
                          : t(`conversationSetup.fields.type.${row.type}`)}
                        {row.required
                          ? t("conversationSetup.fields.requiredSuffix")
                          : null}
                      </>
                    }
                    end={
                      row.active ? null : (
                        <Tag filled>{t("conversationSetup.off")}</Tag>
                      )
                    }
                    key={row.id}
                    lead={<IconTile icon={fieldIcons[row.type]} />}
                    onOpen={
                      data.can_manage
                        ? () => show({ what: "field", row })
                        : undefined
                    }
                    title={<bdi>{row.name}</bdi>}
                  />
                ))}
              </div>
            ) : (
              <EmptyNote
                icon="list"
                title={t("conversationSetup.fields.empty")}
              />
            )
          }
        </SetupContent>
      </Card>
      {open?.what === "tag" && tags.data?.can_manage ? (
        <TagEditor
          onClose={() => setOpen(null)}
          readAll={async () => (await tags.reload())?.items ?? null}
          row={open.row}
          setup={setup}
          tags={tags.data.items}
        />
      ) : null}
      {open?.what === "field" && fields.data?.can_manage ? (
        <FieldEditor
          fields={fields.data.items}
          onClose={() => setOpen(null)}
          readAll={async () => (await fields.reload())?.items ?? null}
          row={open.row}
          setup={setup}
        />
      ) : null}
    </div>
  );
}

function AddButton({
  children,
  onClick,
}: {
  children: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <Button aria-label={children} onClick={onClick}>
      <span className={styles.withIcon}>
        <MarketingIcon name="plus" />
        {t("conversationSetup.add")}
      </span>
    </Button>
  );
}

function NewTag({
  onClose,
  setup,
  tags,
}: {
  onClose: () => void;
  setup: ConversationSetup;
  tags: TagRow[];
}) {
  const { t } = useI18n();
  const [name, setName] = useState("");
  const [problem, setProblem] = useState<SetupProblems["name"]>();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const problemText = useProblemText()(problem);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    const found = checkTagName(name, tags);
    setProblem(found);
    if (found) {
      input.current?.focus();
      return;
    }
    const outcome = await setup.run("TAG_CREATE", { name: name.trim() });
    if (outcome === "conflict") {
      setProblem({ problem: "duplicate" });
      requestAnimationFrame(() => input.current?.focus());
    }
  };
  return (
    <form
      className={styles.newTag}
      data-unsaved={Boolean(name.trim()) || undefined}
      noValidate
      onSubmit={(event) => void add(event)}
    >
      <input
        aria-describedby={problemText ? "setup-new-tag-error" : undefined}
        aria-invalid={problemText ? true : undefined}
        aria-label={t("conversationSetup.tags.name")}
        autoComplete="off"
        dir="auto"
        disabled={setup.blocked}
        onChange={(event) => {
          setName(event.target.value);
          setProblem(undefined);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !setup.busy) onClose();
        }}
        placeholder={t("conversationSetup.tags.name")}
        ref={input}
        value={name}
      />
      <Button
        disabled={setup.blocked && !setup.busy}
        loading={setup.busy}
        type="submit"
        variant="primary"
      >
        {t("conversationSetup.add")}
      </Button>
      <Button disabled={setup.busy} onClick={onClose}>
        {t("common.actions.cancel")}
      </Button>
      {problemText ? (
        <p className={styles.fieldError} id="setup-new-tag-error">
          {problemText}
        </p>
      ) : null}
    </form>
  );
}

function TagEditor({
  onClose,
  readAll,
  row,
  setup,
  tags,
}: {
  onClose: () => void;
  readAll: () => Promise<TagRow[] | null>;
  row: TagRow;
  setup: ConversationSetup;
  tags: TagRow[];
}) {
  const { locale, t } = useI18n();
  const [base, setBase] = useState(row);
  const [name, setName] = useState(row.name);
  const [problem, setProblem] = useState<SetupProblems["name"]>();
  const [conflict, setConflict] = useState<SetupConflict<TagRow> | null>(null);
  const [reading, setReading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const dirty = name !== base.name;
  const guard = useDialogCloseGuard(onClose, setup.busy, dirty, name);

  const settleConflict = async () => {
    setReading(true);
    const next = await readConflict(base, readAll);
    setReading(false);
    setConflict(next);
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const found = checkTagName(
      name,
      tags.filter((tag) => tag.id !== base.id),
    );
    setProblem(found);
    if (found) {
      focusFirstProblem(form.current);
      return;
    }
    setConflict(null);
    const outcome = await setup.run("TAG_SAVE", {
      tag_id: base.id,
      expected_version: base.version,
      name: name.trim(),
    });
    if (outcome === "conflict") await settleConflict();
  };
  const remove = async () => {
    setDeleting(false);
    setConflict(null);
    const outcome = await setup.run("TAG_DELETE", {
      tag_id: base.id,
      expected_version: base.version,
    });
    if (outcome === "conflict") await settleConflict();
  };
  const locked = setup.blocked || reading || conflict?.kind === "gone";

  return (
    <ModalDialog
      aria-labelledby="setup-tag-title"
      className="modal-backdrop"
      close={guard.requestClose}
    >
      <form
        className={`modal ${styles.editor}`}
        data-unsaved={dirty || undefined}
        noValidate
        onSubmit={(event) => void save(event)}
        ref={form}
      >
        <header className={styles.editorHead}>
          <h2 id="setup-tag-title">{t("conversationSetup.tags.edit")}</h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        {deleting ? (
          <DeleteConfirmation
            body={t("conversationSetup.tags.deleteBody", {
              count: formatNumber(base.used, locale),
            })}
            cancel={() => setDeleting(false)}
            confirm={() => void remove()}
            title={t("conversationSetup.tags.deleteTitle", { name: base.name })}
          />
        ) : null}
        <div className={styles.editorBody}>
          <SetupStatus setup={setup} tab="tags" />
          <ConflictNotice
            busy={reading}
            conflict={conflict}
            onKeep={(latest) => {
              setBase(latest);
              setConflict(null);
            }}
            onLatest={(latest) => {
              if (!latest) {
                void settleConflict();
                return;
              }
              setBase(latest);
              setName(latest.name);
              setConflict(null);
            }}
          />
          <fieldset className={styles.fields} disabled={locked}>
            <SetupField label={t("conversationSetup.name")} problem={problem}>
              {(attributes) => (
                <input
                  {...attributes}
                  autoComplete="off"
                  data-modal-initial-focus
                  dir="auto"
                  onChange={(event) => {
                    setName(event.target.value);
                    setProblem(undefined);
                  }}
                  value={name}
                />
              )}
            </SetupField>
          </fieldset>
        </div>
        <EditorActions
          dirty={dirty}
          locked={locked || conflict?.kind === "changed"}
          onCancel={guard.requestClose}
          onDelete={() => setDeleting(true)}
          setup={setup}
        />
      </form>
    </ModalDialog>
  );
}

type FieldForm = Omit<FieldDefinition, "choices"> & { choices: string };
const fieldForm = (row: FieldRow | null): FieldForm => ({
  name: row?.name ?? "",
  type: row?.type ?? "text",
  choices: row?.choices.join("\n") ?? "",
  required: row?.required ?? false,
  active: row?.active ?? true,
});
const fieldDefinition = (form: FieldForm): FieldDefinition => ({
  ...form,
  name: form.name.trim(),
  choices: form.type === "choice" ? choiceLines(form.choices) : [],
});

function FieldEditor({
  fields,
  onClose,
  readAll,
  row,
  setup,
}: {
  fields: FieldRow[];
  onClose: () => void;
  readAll: () => Promise<FieldRow[] | null>;
  row: FieldRow | null;
  setup: ConversationSetup;
}) {
  const { t } = useI18n();
  const [base, setBase] = useState(row);
  const [form, setForm] = useState(() => fieldForm(row));
  const [problems, setProblems] = useState<SetupProblems>({});
  const [checked, setChecked] = useState(false);
  const [conflict, setConflict] = useState<SetupConflict<FieldRow> | null>(
    null,
  );
  const [reading, setReading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const formElement = useRef<HTMLFormElement>(null);
  const dirty = JSON.stringify(form) !== JSON.stringify(fieldForm(base));
  const guard = useDialogCloseGuard(
    onClose,
    setup.busy,
    dirty,
    JSON.stringify(form),
  );
  const check = (value: FieldForm) =>
    checkField(
      fieldDefinition(value),
      fields.filter((field) => field.id !== base?.id),
    );

  const change = (part: Partial<FieldForm>) => {
    const next = { ...form, ...part };
    setForm(next);
    if (checked) setProblems(check(next));
  };
  const settleConflict = async () => {
    setReading(true);
    const next = await readConflict(base, readAll);
    setReading(false);
    // Unchanged and with a free name, only answers of the old type are left as a reason.
    setConflict(
      next.kind === "name" && base && form.type !== base.type
        ? { kind: "type" }
        : next,
    );
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    const found = check(form);
    setChecked(true);
    setProblems(found);
    if (Object.keys(found).length) {
      focusFirstProblem(formElement.current);
      return;
    }
    setConflict(null);
    const input = fieldDefinition(form);
    const outcome = await setup.run(
      base ? "FIELD_SAVE" : "FIELD_CREATE",
      base
        ? { ...input, field_id: base.id, expected_version: base.version }
        : input,
    );
    if (outcome === "conflict") await settleConflict();
  };
  const remove = async () => {
    if (!base) return;
    setDeleting(false);
    setConflict(null);
    const outcome = await setup.run("FIELD_DELETE", {
      field_id: base.id,
      expected_version: base.version,
    });
    if (outcome === "conflict") await settleConflict();
  };
  const locked = setup.blocked || reading || conflict?.kind === "gone";

  return (
    <ModalDialog
      aria-labelledby="setup-field-title"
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
          <h2 id="setup-field-title">
            {t(
              base
                ? "conversationSetup.fields.edit"
                : "conversationSetup.fields.new",
            )}
          </h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        {deleting && base ? (
          <DeleteConfirmation
            body={t("conversationSetup.fields.deleteBody")}
            cancel={() => setDeleting(false)}
            confirm={() => void remove()}
            title={t("conversationSetup.fields.deleteTitle", {
              name: base.name,
            })}
          />
        ) : null}
        <div className={styles.editorBody}>
          <SetupStatus setup={setup} tab="tags" />
          <ConflictNotice
            busy={reading}
            conflict={conflict}
            onKeep={(latest) => {
              setBase(latest);
              setConflict(null);
            }}
            onLatest={(latest) => {
              if (!latest) {
                void settleConflict();
                return;
              }
              setBase(latest);
              setForm(fieldForm(latest));
              setProblems({});
              setConflict(null);
            }}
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
            <SetupField label={t("conversationSetup.fields.type")}>
              {(attributes) => (
                <select
                  {...attributes}
                  onChange={(event) =>
                    change({ type: event.target.value as FieldType })
                  }
                  value={form.type}
                >
                  {(["text", "choice", "date"] as const).map((type) => (
                    <option key={type} value={type}>
                      {t(`conversationSetup.fields.type.${type}`)}
                    </option>
                  ))}
                </select>
              )}
            </SetupField>
            {form.type === "choice" ? (
              <SetupField
                label={t("conversationSetup.fields.choices")}
                problem={problems.choices}
              >
                {(attributes) => (
                  <textarea
                    {...attributes}
                    dir="auto"
                    onChange={(event) =>
                      change({ choices: event.target.value })
                    }
                    rows={5}
                    value={form.choices}
                  />
                )}
              </SetupField>
            ) : null}
            <SetupSwitch
              checked={form.required}
              label={t("conversationSetup.fields.required")}
              onChange={(required) => change({ required })}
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
