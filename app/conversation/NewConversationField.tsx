import type { ReactNode } from "react";
import { useI18n } from "../I18nProvider";
import styles from "./NewConversation.module.css";

/** One labelled control. The error sits under it and is linked by its id. */
export function Field({
  children,
  error,
  id,
  label,
  optional = false,
}: {
  children: (props: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: true;
  }) => ReactNode;
  error?: string;
  id: string;
  label: string;
  optional?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className={styles.field}>
      <label htmlFor={id}>
        {label}
        {optional ? <span> {t("newConversation.optional")}</span> : null}
      </label>
      {children({
        id,
        ...(error
          ? { "aria-describedby": `${id}-error`, "aria-invalid": true as const }
          : {}),
      })}
      {error ? (
        <small className="field-error" id={`${id}-error`}>
          {error}
        </small>
      ) : null}
    </div>
  );
}

/** Pressing the button with a rejected field moves focus to the first one. */
export function focusFirstError(form: HTMLFormElement) {
  requestAnimationFrame(() =>
    form.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus(),
  );
}
