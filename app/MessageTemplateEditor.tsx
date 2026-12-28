"use client";

import {
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  messageTemplateBlanks,
  messageTemplateCategories,
  messageTemplateLanguages,
  messageTemplateLimits,
  messageTemplateProblems,
  parseMessageTemplateDraft,
  type MessageTemplateButton,
  type MessageTemplateContent,
  type MessageTemplateDraft,
  type MessageTemplateProblems,
  type MessageTemplateView,
} from "../packages/core/src/message-template-contract.ts";
import { formatNumber } from "../lib/i18n/format.ts";
import {
  failureKey,
  languageName,
  templateName,
  templatePreview,
} from "../lib/message-templates.ts";
import { IconButton, Segmented } from "./design-system/kit";
import { busyButton, Button } from "./design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "./dialog-close-guard";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { ModalDialog } from "./ModalDialog";
import styles from "./MessageTemplates.module.css";

/** An existing template, or a new one that may start from the text of another language. */
export type EditedTemplate = {
  base: MessageTemplateView | null;
  copyOf?: MessageTemplateView;
};

const start = ({ base, copyOf }: EditedTemplate): MessageTemplateDraft => {
  const from = base ?? copyOf;
  return {
    name: from?.name ?? "",
    language: base?.language ?? "",
    category: from?.category ?? "UTILITY",
    content: from?.content ?? {
      header: null,
      body: "",
      examples: [],
      footer: null,
      buttons: [],
    },
  };
};
const emptyButton = (
  type: MessageTemplateButton["type"],
): MessageTemplateButton =>
  type === "URL"
    ? { type, text: "", url: "" }
    : type === "PHONE_NUMBER"
      ? { type, text: "", phone: "" }
      : { type, text: "" };
const KINDS = [
  [
    "QUICK_REPLY",
    "messageTemplates.editor.addReply",
    messageTemplateLimits.buttons,
  ],
  ["URL", "messageTemplates.editor.addLink", messageTemplateLimits.urlButtons],
  [
    "PHONE_NUMBER",
    "messageTemplates.editor.addPhone",
    messageTemplateLimits.phoneButtons,
  ],
] as const;

export function MessageTemplateEditor({
  edited,
  mutationHeaders,
  onClose,
  onSaved,
}: {
  edited: EditedTemplate;
  mutationHeaders: Record<string, string>;
  onClose: () => void;
  onSaved: (view: MessageTemplateView) => void;
}) {
  const { t, locale } = useI18n();
  const { base } = edited;
  const titleId = useId();
  const [initial] = useState(() => start(edited));
  const [draft, setDraft] = useState(initial);
  const [problems, setProblems] = useState<MessageTemplateProblems>({});
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const token = JSON.stringify(draft);
  const guard = useDialogCloseGuard(
    onClose,
    busy,
    token !== JSON.stringify(initial),
    token,
  );
  const languages = useMemo(() => {
    const collator = new Intl.Collator(locale);
    return messageTemplateLanguages
      .map((code) => ({ code, name: languageName(code, locale) }))
      .sort((a, b) => collator.compare(a.name, b.name));
  }, [locale]);
  const { content } = draft;
  const blanks = messageTemplateBlanks(content.body) ?? 0;
  const sent = Boolean(base?.submissions.length);

  const apply = (next: MessageTemplateDraft) => {
    setDraft(next);
    if (checked) setProblems(messageTemplateProblems(clean(next)));
  };
  const change = (part: Partial<MessageTemplateContent>) =>
    apply({ ...draft, content: { ...content, ...part } });
  const changeButton = (index: number, button: MessageTemplateButton) =>
    change({
      buttons: content.buttons.map((item, at) =>
        at === index ? button : item,
      ),
    });
  const addBlank = () => {
    const field = text.current;
    const from = field?.selectionStart ?? content.body.length;
    const to = field?.selectionEnd ?? from;
    const blank = `{{${blanks + 1}}}`;
    change({
      body: content.body.slice(0, from) + blank + content.body.slice(to),
    });
    requestAnimationFrame(() => {
      field?.focus();
      field?.setSelectionRange(from + blank.length, from + blank.length);
    });
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const cleaned = clean(draft);
    const found = messageTemplateProblems(cleaned);
    setDraft(cleaned);
    setChecked(true);
    setProblems(found);
    setFailure(null);
    if (Object.keys(found).length) {
      requestAnimationFrame(() =>
        form.current
          ?.querySelector<HTMLElement>('[aria-invalid="true"]')
          ?.focus(),
      );
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(
        `/api/message-templates${base ? `/${base.id}` : ""}`,
        {
          method: base ? "PUT" : "POST",
          headers: { ...mutationHeaders, "content-type": "application/json" },
          body: JSON.stringify({
            ...cleaned,
            ...(base ? { expectedRevision: base.revision } : {}),
          }),
        },
      );
      const value = (await response.json()) as MessageTemplateView & {
        code?: unknown;
      };
      if (response.ok) {
        onSaved(value);
        return;
      }
      setFailure(t(failureKey(value.code)));
    } catch {
      setFailure(t(failureKey(null)));
    }
    setBusy(false);
  };

  return (
    <ModalDialog
      aria-labelledby={titleId}
      className="modal-backdrop"
      close={guard.requestClose}
    >
      <form
        className={`modal ${styles.editor}`}
        data-template-editor
        data-unsaved={guard.dirty || undefined}
        noValidate
        onSubmit={(event) => void save(event)}
        ref={form}
      >
        <header className={styles.editorHead}>
          <h2 id={titleId}>
            {t(base ? "messageTemplates.editor.edit" : "messageTemplates.new")}
          </h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            onClick={guard.requestClose}
          />
        </header>
        <DirtyCloseConfirmation guard={guard} />
        <div className={styles.editorBody}>
          <fieldset className={styles.fields} disabled={busy}>
            <div className={styles.pair}>
              <Field
                label={t("messageTemplates.editor.name")}
                hint={t("messageTemplates.editor.nameHint")}
                problem={problems.name}
              >
                {(attributes) => (
                  <input
                    {...attributes}
                    autoComplete="off"
                    data-modal-initial-focus={!edited.copyOf && !sent}
                    dir="ltr"
                    maxLength={messageTemplateLimits.name}
                    onChange={(event) =>
                      apply({
                        ...draft,
                        name: templateName(event.target.value),
                      })
                    }
                    readOnly={sent}
                    value={draft.name}
                  />
                )}
              </Field>
              <Field
                label={t("messageTemplates.editor.language")}
                problem={problems.language}
              >
                {(attributes) => (
                  <select
                    {...attributes}
                    data-modal-initial-focus={Boolean(edited.copyOf)}
                    disabled={sent}
                    onChange={(event) =>
                      apply({ ...draft, language: event.target.value })
                    }
                    value={draft.language}
                  >
                    <option value="">
                      {t("messageTemplates.editor.languageChoose")}
                    </option>
                    {languages.map(({ code, name }) => (
                      <option key={code} value={code}>
                        {name}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
            <div className={styles.field}>
              <span className={styles.label}>
                {t("messageTemplates.editor.category")}
              </span>
              <Segmented
                label={t("messageTemplates.editor.category")}
                onChange={(category) => apply({ ...draft, category })}
                options={messageTemplateCategories.map((value) => ({
                  value,
                  label: t(`messageTemplates.category.${value}`),
                }))}
                value={draft.category}
              />
              <p className={styles.hint}>
                {t(`messageTemplates.categoryHint.${draft.category}`)}
              </p>
            </div>
            <Field
              label={t("messageTemplates.editor.header")}
              problem={problems.header}
            >
              {(attributes) => (
                <input
                  {...attributes}
                  dir="auto"
                  onChange={(event) =>
                    change({ header: event.target.value || null })
                  }
                  value={content.header ?? ""}
                />
              )}
            </Field>
            <Field
              label={t("messageTemplates.editor.body")}
              hint={t("messageTemplates.editor.count", {
                count: formatNumber([...content.body].length, locale),
                limit: formatNumber(messageTemplateLimits.body, locale),
              })}
              problem={problems.body}
            >
              {(attributes) => (
                <textarea
                  {...attributes}
                  dir="auto"
                  onChange={(event) => change({ body: event.target.value })}
                  ref={text}
                  rows={6}
                  value={content.body}
                />
              )}
            </Field>
            <div className={styles.chips}>
              <button
                disabled={blanks >= messageTemplateLimits.parameters}
                onClick={addBlank}
                type="button"
              >
                <MarketingIcon name="plus" />
                {t("messageTemplates.editor.addBlank")}
              </button>
              <span className={styles.hint}>
                {t("messageTemplates.editor.blankHint", { example: "{{1}}" })}
              </span>
            </div>
            {blanks ? (
              <div className={styles.samples}>
                {Array.from({ length: blanks }, (_, index) => (
                  <Field
                    key={index}
                    label={t("messageTemplates.editor.sample", {
                      blank: `{{${index + 1}}}`,
                    })}
                    problem={problems[`examples.${index}`]}
                  >
                    {(attributes) => (
                      <input
                        {...attributes}
                        autoComplete="off"
                        dir="auto"
                        onChange={(event) =>
                          change({
                            examples: Array.from({ length: blanks }, (_, at) =>
                              at === index
                                ? event.target.value
                                : (content.examples[at] ?? ""),
                            ),
                          })
                        }
                        value={content.examples[index] ?? ""}
                      />
                    )}
                  </Field>
                ))}
                <p className={styles.hint}>
                  {t("messageTemplates.editor.sampleHint")}
                </p>
              </div>
            ) : null}
            <Field
              label={t("messageTemplates.editor.footer")}
              problem={problems.footer}
            >
              {(attributes) => (
                <input
                  {...attributes}
                  dir="auto"
                  onChange={(event) =>
                    change({ footer: event.target.value || null })
                  }
                  value={content.footer ?? ""}
                />
              )}
            </Field>
            <fieldset className={styles.buttons}>
              <legend>{t("messageTemplates.editor.buttons")}</legend>
              {content.buttons.map((button, index) => (
                <div className={styles.button} key={index}>
                  <span className={styles.kind}>
                    {t(`messageTemplates.button.${button.type}`)}
                  </span>
                  <IconButton
                    icon="trash"
                    label={t("messageTemplates.editor.removeButton", {
                      number: formatNumber(index + 1, locale),
                    })}
                    onClick={() =>
                      change({
                        buttons: content.buttons.filter(
                          (_, at) => at !== index,
                        ),
                      })
                    }
                  />
                  <Field
                    label={t("messageTemplates.editor.buttonText")}
                    problem={problems[`buttons.${index}.text`]}
                  >
                    {(attributes) => (
                      <input
                        {...attributes}
                        dir="auto"
                        onChange={(event) =>
                          changeButton(index, {
                            ...button,
                            text: event.target.value,
                          })
                        }
                        value={button.text}
                      />
                    )}
                  </Field>
                  {button.type === "URL" ? (
                    <Field
                      label={t("messageTemplates.editor.url")}
                      problem={problems[`buttons.${index}.url`]}
                    >
                      {(attributes) => (
                        <input
                          {...attributes}
                          dir="ltr"
                          inputMode="url"
                          onChange={(event) =>
                            changeButton(index, {
                              ...button,
                              url: event.target.value,
                            })
                          }
                          value={button.url}
                        />
                      )}
                    </Field>
                  ) : button.type === "PHONE_NUMBER" ? (
                    <Field
                      label={t("messageTemplates.editor.phone")}
                      problem={problems[`buttons.${index}.phone`]}
                    >
                      {(attributes) => (
                        <input
                          {...attributes}
                          dir="ltr"
                          inputMode="tel"
                          onChange={(event) =>
                            changeButton(index, {
                              ...button,
                              phone: event.target.value,
                            })
                          }
                          value={button.phone}
                        />
                      )}
                    </Field>
                  ) : null}
                </div>
              ))}
              <div className={styles.chips}>
                {KINDS.map(([type, key, limit]) => (
                  <button
                    disabled={
                      content.buttons.length >= messageTemplateLimits.buttons ||
                      content.buttons.filter((item) => item.type === type)
                        .length >= limit
                    }
                    key={type}
                    onClick={() =>
                      change({
                        buttons: [...content.buttons, emptyButton(type)],
                      })
                    }
                    type="button"
                  >
                    <MarketingIcon name="plus" />
                    {t(key)}
                  </button>
                ))}
              </div>
            </fieldset>
          </fieldset>
          <div
            aria-label={t("messageTemplates.editor.preview")}
            className={styles.preview}
            role="group"
          >
            <TemplateBubble content={content} />
          </div>
        </div>
        {failure ? (
          <p className={styles.problem} role="alert">
            {failure}
          </p>
        ) : null}
        <footer className="modal-actions">
          <Button
            data-modal-cancel
            disabled={busy}
            {...busyButton(busy)}
            onClick={guard.requestClose}
          >
            {t("common.actions.cancel")}
          </Button>
          <Button loading={busy} type="submit" variant="primary">
            {t("messageTemplates.editor.save")}
          </Button>
        </footer>
      </form>
    </ModalDialog>
  );
}

/** Trims as the service does, and puts buttons of one kind together. */
const clean = (draft: MessageTemplateDraft) =>
  parseMessageTemplateDraft({
    ...draft,
    content: {
      ...draft.content,
      examples: Array.from(
        { length: messageTemplateBlanks(draft.content.body) ?? 0 },
        (_, index) => draft.content.examples[index] ?? "",
      ),
    },
  }) ?? draft;

function Field({
  children,
  hint,
  label,
  problem,
}: {
  children: (attributes: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: true;
  }) => ReactNode;
  hint?: string;
  label: string;
  problem?: MessageTemplateProblems[string];
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const described = [
    problem ? `${id}-error` : null,
    hint ? `${id}-hint` : null,
  ].filter(Boolean);
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        ...(described.length
          ? { "aria-describedby": described.join(" ") }
          : {}),
        ...(problem ? { "aria-invalid": true as const } : {}),
      })}
      {problem ? (
        <p className={styles.fieldError} id={`${id}-error`}>
          {t(`messageTemplates.problem.${problem.code}`, {
            limit: formatNumber(problem.limit ?? 0, locale),
          })}
        </p>
      ) : null}
      {hint ? (
        <p className={styles.hint} id={`${id}-hint`}>
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** The message as the customer sees it, with the samples in its blanks. */
export function TemplateBubble({
  content,
}: {
  content: MessageTemplateContent;
}) {
  return (
    <div className={styles.bubble} dir="auto">
      {content.header ? <strong>{content.header}</strong> : null}
      <p dir="auto">
        {content.body.trim()
          ? templatePreview(content).map((part, index) =>
              part.blank ? <mark key={index}>{part.text}</mark> : part.text,
            )
          : "…"}
      </p>
      {content.footer ? <small>{content.footer}</small> : null}
      {content.buttons.length ? (
        <ul>
          {content.buttons.map((button, index) => (
            <li key={index}>
              <MarketingIcon
                name={
                  button.type === "URL"
                    ? "link"
                    : button.type === "PHONE_NUMBER"
                      ? "phone"
                      : "reply"
                }
              />
              <bdi>{button.text || "…"}</bdi>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
