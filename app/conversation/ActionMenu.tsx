"use client";

import { useRef, type RefObject } from "react";
import { MarketingIcon } from "../MarketingIcon";
import { AnchoredLayer, useFocusOnOpen } from "./AnchoredLayer";
import type { MenuAction } from "./contracts";
import { nextMenuIndex } from "./piece-logic";
import styles from "./ActionMenu.module.css";

// The menu only exists after a press, so the browser is always there to ask.
const shortcutText = (shortcut: NonNullable<MenuAction["shortcut"]>) =>
  shortcut === "enter"
    ? "Enter"
    : /Mac|iPhone|iPad/u.test(navigator.platform)
      ? "\u2318 Enter"
      : "Ctrl Enter";

/** The open menu of a message, the header or the send button. Render it while it is open. */
export function ActionMenu({
  actions,
  alignEnd,
  anchorRef,
  id,
  label,
  onClose,
}: {
  actions: readonly MenuAction[];
  alignEnd?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  id?: string;
  label: string;
  onClose: () => void;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useFocusOnOpen(listRef);
  return (
    <AnchoredLayer alignEnd={alignEnd} anchorRef={anchorRef} onClose={onClose}>
      <div
        aria-label={label}
        className={styles.menu}
        id={id}
        onKeyDown={(event) => {
          const items = [
            ...listRef.current!.querySelectorAll<HTMLElement>(
              '[role="menuitem"]',
            ),
          ];
          const next = nextMenuIndex(
            items.indexOf(document.activeElement as HTMLElement),
            event.key,
            items.length,
          );
          if (next === null) return;
          event.preventDefault();
          items[next]!.focus();
        }}
        ref={listRef}
        role="menu"
        tabIndex={-1}
      >
        {actions.map((action) => (
          <button
            aria-disabled={action.disabled || undefined}
            className={styles.item}
            data-danger={action.danger || undefined}
            key={action.id}
            onClick={() => {
              if (action.disabled) return;
              // Focus goes back first, so an action may still move it somewhere better.
              anchorRef.current?.focus({ preventScroll: true });
              onClose();
              action.onSelect();
            }}
            role="menuitem"
            tabIndex={-1}
            type="button"
          >
            {action.icon ? <MarketingIcon name={action.icon} /> : null}
            <span>{action.label}</span>
            {action.shortcut ? (
              <kbd dir="ltr">{shortcutText(action.shortcut)}</kbd>
            ) : null}
          </button>
        ))}
      </div>
    </AnchoredLayer>
  );
}
