import type { ReactNode } from "react";
import { MarketingIcon } from "../MarketingIcon";
import { Button } from "../design-system/primitives";
import styles from "./AdminPages.module.css";

export function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      aria-checked={checked}
      aria-label={label}
      className={styles.switch}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      role="switch"
      type="button"
    >
      <span aria-hidden="true" />
    </button>
  );
}

/** Shown while the outcome of the last change is not known. Nothing else can be saved until it is. */
export function PendingChange({
  busy,
  cancel,
  check,
  message,
  onCancel,
  onCheck,
}: {
  busy: boolean;
  cancel: string;
  check: string;
  message: string;
  onCancel: () => void;
  onCheck: () => void;
}) {
  return (
    <div className={styles.band} data-hue="amber">
      <MarketingIcon name="alert" />
      <div className={styles.bandText}>
        <p role="alert">{message}</p>
      </div>
      <div className={styles.actions}>
        <Button disabled={busy} onClick={onCheck}>
          {check}
        </Button>
        <Button disabled={busy} onClick={onCancel}>
          {cancel}
        </Button>
      </div>
    </div>
  );
}

export function Field({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <label className={styles.field}>
      {label}
      {children}
    </label>
  );
}
