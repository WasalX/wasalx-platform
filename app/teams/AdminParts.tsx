import type { ReactNode, Ref } from "react";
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

/** Way back to the list and the name of the open record; the shell keeps the page title. */
export function RecordHead({
  back,
  disabled,
  onBack,
  title,
  titleRef,
}: {
  back: string;
  disabled?: boolean;
  onBack: () => void;
  title: string;
  titleRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <>
      <button
        className={styles.back}
        disabled={disabled}
        onClick={onBack}
        type="button"
      >
        <MarketingIcon name="chevronstart" />
        {back}
      </button>
      <h2 className={styles.title} ref={titleRef} tabIndex={-1}>
        <bdi>{title}</bdi>
      </h2>
    </>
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
