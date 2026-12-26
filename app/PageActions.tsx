"use client";

import { useSyncExternalStore, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { MarketingIcon } from "./MarketingIcon";
import styles from "./PageRecord.module.css";

export const PAGE_ACTIONS_ID = "page-actions";
export const PAGE_RECORD_ID = "page-record";
const subscribe = () => () => {};

function useSlot(id: string) {
  return useSyncExternalStore(
    subscribe,
    () => document.getElementById(id),
    () => null,
  );
}

/** Puts a screen's buttons beside the page title in the shell. Use at most one primary button. */
export function PageActions({ children }: { children: ReactNode }) {
  const slot = useSlot(PAGE_ACTIONS_ID);
  return slot ? createPortal(children, slot) : null;
}

/** Puts an open record's own heading in place of the page title. Without the shell it stands where it is rendered. */
export function PageRecordHead({ children }: { children: ReactNode }) {
  const slot = useSlot(PAGE_RECORD_ID);
  return slot ? createPortal(children, slot) : children;
}

/**
 * The open record inside a section: the way back and its name take the place of the page title,
 * which stays the page's heading for screen readers. Without the shell it stands where it is rendered.
 */
export function PageRecord({
  back,
  disabled,
  onBack,
  title,
  titleId,
  titleRef,
}: {
  back: string;
  disabled?: boolean;
  onBack: () => void;
  title: string;
  titleId?: string;
  titleRef?: Ref<HTMLHeadingElement>;
}) {
  return (
    <PageRecordHead>
      <div className={styles.record}>
        <button
          className={styles.back}
          disabled={disabled}
          onClick={onBack}
          type="button"
        >
          <MarketingIcon name="chevronstart" />
          <span>{back}</span>
        </button>
        <h2 className={styles.title} id={titleId} ref={titleRef} tabIndex={-1}>
          <bdi>{title}</bdi>
        </h2>
      </div>
    </PageRecordHead>
  );
}
