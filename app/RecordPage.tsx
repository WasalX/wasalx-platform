"use client";

import { MarketingIcon } from "./MarketingIcon";
import { ModalDialog } from "./ModalDialog";
import styles from "./RecordPage.module.css";

type FrameProps = React.ComponentPropsWithoutRef<typeof ModalDialog> & {
  /** Settings keeps its sections in view beside the record. */
  settings?: boolean;
};

const join = (...names: Array<string | false | undefined>) =>
  names.filter(Boolean).join(" ");

/** The menu control drawn under the pointer; the open record makes the menu itself inert. */
function menuControlAt(record: HTMLElement, x: number, y: number) {
  return [
    ...document.querySelectorAll<HTMLElement>("nav a[href], nav button"),
  ].find((control) => {
    if (record.contains(control)) return false;
    const box = control.getBoundingClientRect();
    return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
  });
}

/**
 * One record opened from a list. It behaves as a dialog (focus, Escape, unsaved changes) and looks like a page:
 * the menu stays in view, and pressing a place in it leaves the record through the same close request.
 */
export function RecordPage({
  children,
  className,
  close,
  settings = false,
  ...props
}: FrameProps) {
  return (
    <ModalDialog
      {...props}
      className={join("modal-backdrop", styles.frame, className)}
      close={close}
      data-settings={settings || undefined}
      onMouseDown={(event) => {
        const record = event.currentTarget;
        if (event.target !== record || event.button !== 0) return;
        const control = menuControlAt(record, event.clientX, event.clientY);
        if (!control) return;
        close();
        // A record that is busy or holds unsaved changes stays open, and so does the page behind it.
        requestAnimationFrame(() => {
          if (!record.isConnected) control.click();
        });
      }}
    >
      {children}
    </ModalDialog>
  );
}

/** The page inside the frame. */
export function RecordSheet({
  className,
  ...props
}: React.ComponentPropsWithRef<"div">) {
  return <div {...props} className={join("modal", styles.sheet, className)} />;
}

/** The way back, the record's name, and its actions. */
export function RecordHead({
  back,
  children,
  disabled,
  onBack,
  title,
}: {
  back: string;
  children?: React.ReactNode;
  disabled?: boolean;
  onBack: () => void;
  /** The heading, and the line under it when there is one. */
  title: React.ReactNode;
}) {
  return (
    <div className={`modal-head ${styles.head}`}>
      <button
        className={styles.back}
        disabled={disabled}
        onClick={onBack}
        type="button"
      >
        <MarketingIcon name="chevronstart" />
        <span>{back}</span>
      </button>
      <div className={styles.title}>{title}</div>
      {children ? <div className={styles.actions}>{children}</div> : null}
    </div>
  );
}
