import { useEffect, useId, useState } from "react";
import { formatNativeDateValue } from "../../lib/i18n/format";
import type {
  ConversationFieldsResult,
  FieldList,
  FieldRow,
  FieldValues,
} from "../../lib/tags-contract";
import { useI18n } from "../I18nProvider";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { NativeDateField } from "../tenant-ui";
import { refused } from "./conversation-save";
import { InlineSelect } from "./InlineSelect";
import { SaveNotice } from "./SaveNotice";
import { useConversationSave } from "./use-conversation-save";
import styles from "./ConversationDetails.module.css";

type FieldsInput = { values: FieldValues };

export function FieldEditor({
  canEdit,
  disabled,
  execute,
  onChanged,
  recoveryScope,
  ticketId,
}: {
  canEdit: boolean;
  disabled: boolean;
  execute: WorkspaceExecutor;
  onChanged: () => void;
  recoveryScope?: string;
  ticketId: string;
}) {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<{
    fields: FieldRow[];
    values: FieldValues;
  } | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const saver = useConversationSave<FieldsInput, ConversationFieldsResult>({
    operation: "CONVERSATION_FIELDS_SAVE",
    ticketId,
    recoveryScope,
    merge: (earlier, later) => ({
      values: { ...earlier?.values, ...later.values },
    }),
  });

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      execute<FieldList>("FIELD_LIST", {}, controller.signal),
      execute<FieldsInput>(
        "CONVERSATION_FIELDS_SHOW",
        { ticket_id: ticketId },
        controller.signal,
      ),
    ]).then(
      ([list, answers]) => {
        if (controller.signal.aborted) return;
        setLoaded({
          fields: list.items.filter((field) => field.active),
          values: answers.values,
        });
        setLoadFailed(false);
      },
      (cause: unknown) => {
        // A workspace without conversation fields has nothing to show here.
        if (!controller.signal.aborted) setLoadFailed(!refused(cause));
      },
    );
    return () => controller.abort();
  }, [attempt, execute, saver.recovered, ticketId]);

  const context = { execute, onSaved: onChanged };
  const values = {
    ...loaded?.values,
    ...saver.confirmed?.input.values,
    ...saver.failed?.values,
    ...saver.pending?.values,
  };
  const fields = loaded?.fields.filter((field) => canEdit || values[field.id]);
  const notice = (
    <SaveNotice
      onCheck={() => saver.check(context, canEdit)}
      onRetry={
        canEdit && saver.failed
          ? () => void saver.save(context, saver.failed!)
          : undefined
      }
      status={saver.status}
    />
  );
  if (loadFailed && !loaded)
    return (
      <p className={styles.notice} role="alert">
        {t("details.fieldsFailed")}
        <button onClick={() => setAttempt(attempt + 1)} type="button">
          {t("details.tryAgain")}
        </button>
      </p>
    );
  if (!fields?.length) return saver.status === "unknown" ? notice : null;
  return (
    <section
      aria-label={t("details.fields")}
      className={styles.rows}
      data-unsaved={saver.status === "failed" ? "true" : undefined}
    >
      {fields.map((field) => (
        <Field
          canEdit={canEdit}
          disabled={disabled || saver.status === "unknown"}
          field={field}
          key={field.id}
          onSave={(value) =>
            void saver.save(context, {
              values: { ...saver.failed?.values, [field.id]: value },
            })
          }
          value={values[field.id] ?? ""}
        />
      ))}
      {notice}
    </section>
  );
}

function Field({
  canEdit,
  disabled,
  field,
  onSave,
  value,
}: {
  canEdit: boolean;
  disabled: boolean;
  field: FieldRow;
  onSave: (value: string) => void;
  value: string;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [missing, setMissing] = useState(false);
  const commit = (next: string) => {
    const answer = next.trim();
    const empty = field.required && !answer && value !== "";
    setMissing(empty);
    // An empty required answer stays on screen beside its message; nothing is sent.
    setDraft(empty ? next : null);
    if (!empty && answer !== value) onSave(answer);
  };
  if (!canEdit)
    return (
      <div className={styles.row}>
        <span>{field.name}</span>
        <b>
          <bdi>
            {field.type === "date"
              ? formatNativeDateValue(value, "date", locale)
              : value}
          </bdi>
        </b>
      </div>
    );
  const error = missing ? (
    <p className={styles.notice} id={`${id}-error`} role="alert">
      {t("details.required")}
    </p>
  ) : null;
  const described = missing ? `${id}-error` : undefined;
  if (field.type === "choice")
    return (
      <div className={styles.row}>
        <label htmlFor={id}>{field.name}</label>
        <InlineSelect
          disabled={disabled}
          id={id}
          onChange={onSave}
          options={[
            ...(field.required && value
              ? []
              : [{ value: "", label: t("details.notSet") }]),
            // An answer that is no longer offered stays visible until it is changed.
            ...(value && !field.choices.includes(value)
              ? [{ value, label: value }]
              : []),
            ...field.choices.map((choice) => ({
              value: choice,
              label: choice,
            })),
          ]}
          value={value}
        />
      </div>
    );
  if (field.type === "date")
    return (
      <div className={`${styles.row} ${styles.dateRow}`}>
        <NativeDateField
          aria-invalid={missing || undefined}
          disabled={disabled}
          help={missing ? t("details.required") : undefined}
          label={field.name}
          max="9999-12-31"
          onBlur={() => draft !== null && commit(draft)}
          onChange={(event) => setDraft(event.currentTarget.value)}
          type="date"
          value={draft ?? value}
        />
      </div>
    );
  return (
    <>
      <div className={styles.row}>
        <label htmlFor={id}>{field.name}</label>
        <input
          aria-describedby={described}
          aria-invalid={missing || undefined}
          className={styles.textField}
          disabled={disabled}
          id={id}
          maxLength={500}
          onBlur={() => draft !== null && commit(draft)}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              event.currentTarget.blur();
          }}
          placeholder={t("details.notSet")}
          value={draft ?? value}
        />
      </div>
      {error}
    </>
  );
}
