"use client";

import { useId, type Ref } from "react";
import { useI18n } from "../I18nProvider";
import costStyles from "../MetaCostUsage.module.css";

/** The operators' file field: a button in the page's language and the chosen file's name. */
export function OperatorFile({
  label,
  inputRef,
  fileName,
  accept = ".json,application/json",
  disabled = false,
  onSelect,
}: {
  label: string;
  inputRef?: Ref<HTMLInputElement>;
  fileName: string;
  accept?: string;
  disabled?: boolean;
  onSelect: (file: File | undefined) => void;
}) {
  const { t } = useI18n();
  const statusId = useId();
  return (
    <div className={costStyles.filePicker}>
      <label>
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          disabled={disabled}
          className="wx-visually-hidden"
          aria-describedby={statusId}
          // The same file can be chosen again after a failed attempt.
          onClick={(event) => {
            event.currentTarget.value = "";
          }}
          onChange={(event) => onSelect(event.currentTarget.files?.[0])}
        />
        <span className="wx-button">{label}</span>
      </label>
      <span id={statusId} role="status" className={costStyles.fileStatus}>
        {fileName ? (
          <>
            {t("cost.manage.selectedFile")} <bdi>{fileName}</bdi>
          </>
        ) : (
          t("cost.manage.noFile")
        )}
      </span>
    </div>
  );
}
