"use client";

import { useCallback, useLayoutEffect, useRef } from "react";

type Props = Omit<React.ComponentPropsWithoutRef<"dialog">, "open"> & {
  close: () => void;
  focusVersion?: unknown;
  /** The control that opens this record, for when focus has no origin to return to. */
  returnFocus?: () => HTMLElement | null;
};

const closeRequestAttributes = { closedby: "closerequest" } as const;

const focusableControlSelector = [
  "a[href]",
  "summary",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function focusableControls(container: HTMLElement) {
  return [
    ...container.querySelectorAll<HTMLElement>(focusableControlSelector),
  ].filter(
    (control) =>
      !control.closest("[inert],[aria-hidden='true']") &&
      control.getClientRects().length > 0,
  );
}

// A page load or deep link leaves focus on the body, which is no origin to return to.
function focusOrigin() {
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active !== document.body &&
    active !== document.documentElement
    ? active
    : null;
}

// Inline drafts can close together with a discard dialog. Restore focus after
// its cleanup, skipping controls that are still disabled during a save.
export function useEditorReturnFocus(open: boolean) {
  const pending = useRef<{
    origin: HTMLElement | null;
    originId?: string;
    rowId?: string;
  } | null>(null);
  const wasOpen = useRef(open);
  useLayoutEffect(() => {
    const closing = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closing || !pending.current) return;
    const { origin, originId, rowId } = pending.current;
    const frame = window.requestAnimationFrame(() => {
      pending.current = null;
      const liveOrigin = origin?.isConnected
        ? origin
        : originId
          ? document.getElementById(originId)
          : null;
      const row = rowId ? document.getElementById(rowId) : null;
      const heading =
        document.querySelector<HTMLElement>("#page-record h2[tabindex]") ??
        document.querySelector<HTMLElement>("main h1");
      for (const target of [liveOrigin, row, heading]) {
        if (!target?.isConnected) continue;
        target.focus({ preventScroll: true });
        if (document.activeElement === target) {
          target.scrollIntoView({ block: "nearest", inline: "nearest" });
          break;
        }
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);
  return useCallback((rowId?: string) => {
    const origin = focusOrigin();
    pending.current = {
      origin,
      originId: origin?.id || undefined,
      rowId,
    };
  }, []);
}

export function useEditorEscape(
  containerRef: React.RefObject<HTMLElement | null>,
  requestClose: () => void,
  options?: {
    active?: boolean;
    disabled?: boolean;
    ignore?: (target: EventTarget | null) => boolean;
  },
) {
  const active = options?.active ?? true;
  const requestCloseRef = useRef(requestClose);
  const disabledRef = useRef(Boolean(options?.disabled));
  const ignoreRef = useRef(options?.ignore);
  useLayoutEffect(() => {
    requestCloseRef.current = requestClose;
    disabledRef.current = Boolean(options?.disabled);
    ignoreRef.current = options?.ignore;
  }, [requestClose, options?.disabled, options?.ignore]);

  useLayoutEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        disabledRef.current ||
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        ignoreRef.current?.(event.target)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      requestCloseRef.current();
    };
    container.addEventListener("keydown", onKeyDown);
    return () => container.removeEventListener("keydown", onKeyDown);
  }, [active, containerRef]);
}

function isolateSiblings(target: HTMLElement, boundary: HTMLElement) {
  const states: Array<{ element: HTMLElement; inert: boolean }> = [];
  let current = target;
  while (current !== boundary) {
    const parent = current.parentElement;
    if (!parent) break;
    for (const sibling of parent.children) {
      if (sibling === current || !(sibling instanceof HTMLElement)) continue;
      states.push({ element: sibling, inert: sibling.inert });
      sibling.inert = true;
    }
    current = parent;
  }
  return () => {
    for (const { element, inert } of states.reverse()) element.inert = inert;
  };
}

export function ModalDialog({
  close,
  focusVersion,
  returnFocus,
  children,
  onCancel,
  onClose,
  ...props
}: Props) {
  const modalRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef(close);
  const returnFocusRef = useRef(returnFocus);

  useLayoutEffect(() => {
    closeRef.current = close;
    returnFocusRef.current = returnFocus;
  }, [close, returnFocus]);

  useLayoutEffect(() => {
    const modal = modalRef.current;
    if (!modal) return;

    const previousFocus = focusOrigin();
    let restoreIsolation: () => void = () => undefined;
    if (typeof modal.showModal === "function") modal.showModal();
    else {
      modal.setAttribute("open", "");
      restoreIsolation = isolateSiblings(modal, document.body);
    }

    const initialFocus =
      modal.querySelector<HTMLElement>("[data-modal-initial-focus]") ??
      modal.querySelector<HTMLElement>("[data-modal-cancel]") ??
      modal.querySelector<HTMLElement>(
        ".modal-actions .secondary:not(:disabled)",
      ) ??
      modal.querySelector<HTMLElement>(".modal-head > button:not(:disabled)") ??
      modal.querySelector<HTMLElement>(
        "button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),a[href]",
      );
    initialFocus?.focus({ preventScroll: true });

    const retainFocus = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusableControls(modal);
      if (!controls.length) {
        event.preventDefault();
        modal.focus({ preventScroll: true });
        return;
      }
      const first = controls[0]!;
      const last = controls.at(-1)!;
      const active = document.activeElement;
      if (
        event.shiftKey &&
        (active === first || !controls.includes(active as HTMLElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || !controls.includes(active as HTMLElement))
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    modal.addEventListener("keydown", retainFocus);

    const restoreFocus = () => {
      const target = previousFocus?.isConnected
        ? previousFocus
        : (returnFocusRef.current?.() ??
          document.querySelector<HTMLElement>("main h1"));
      if (target?.isConnected) target.focus({ preventScroll: true });
    };
    return () => {
      // Avoid dispatching a close event during React Strict Mode's effect rehearsal.
      if (modal.open) modal.removeAttribute("open");
      modal.removeEventListener("keydown", retainFocus);
      restoreIsolation();
      restoreFocus();
      queueMicrotask(() => {
        if (!modal.isConnected) restoreFocus();
      });
    };
  }, []);

  useLayoutEffect(() => {
    if (focusVersion === undefined) return;
    modalRef.current
      ?.querySelector<HTMLElement>("[data-modal-initial-focus]")
      ?.focus({ preventScroll: true });
  }, [focusVersion]);

  return (
    <dialog
      {...props}
      {...closeRequestAttributes}
      ref={modalRef}
      aria-modal="true"
      onCancel={(event) => {
        onCancel?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        close();
      }}
      onClose={(event) => {
        onClose?.(event);
      }}
    >
      {children}
    </dialog>
  );
}

type InlineConfirmationProps = Omit<
  React.ComponentPropsWithoutRef<"div">,
  "onKeyDown"
> & {
  cancel: () => void;
  busy?: boolean;
};

export function InlineConfirmation({
  cancel,
  busy = false,
  children,
  ...props
}: InlineConfirmationProps) {
  const confirmationRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef(cancel);
  const busyRef = useRef(busy);

  useLayoutEffect(() => {
    cancelRef.current = cancel;
    busyRef.current = busy;
  }, [busy, cancel]);

  useLayoutEffect(() => {
    const confirmation = confirmationRef.current;
    if (
      busy &&
      confirmation?.contains(document.activeElement) &&
      document.activeElement instanceof HTMLButtonElement &&
      document.activeElement.disabled
    ) {
      confirmation.focus({ preventScroll: true });
    }
  }, [busy]);

  useLayoutEffect(() => {
    const confirmation = confirmationRef.current;
    if (!confirmation) return;
    const previousFocus = focusOrigin();
    const enclosingDialog = confirmation.closest("dialog");
    const restoreIsolation = isolateSiblings(
      confirmation,
      confirmation.closest("dialog") ?? document.body,
    );
    const initialFocus =
      confirmation.querySelector<HTMLElement>(
        "[data-inline-confirm-initial-focus]",
      ) ?? focusableControls(confirmation)[0];
    (initialFocus ?? confirmation).focus({ preventScroll: true });
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (!busyRef.current) cancelRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusableControls(confirmation);
      if (!controls.length) {
        event.preventDefault();
        confirmation.focus({ preventScroll: true });
        return;
      }
      const first = controls[0]!;
      const last = controls.at(-1)!;
      if (
        event.shiftKey &&
        (document.activeElement === first ||
          !confirmation.contains(document.activeElement))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (document.activeElement === last ||
          !confirmation.contains(document.activeElement))
      ) {
        event.preventDefault();
        first.focus();
      }
    };
    confirmation.addEventListener("keydown", handleEscape);
    return () => {
      confirmation.removeEventListener("keydown", handleEscape);
      restoreIsolation();
      queueMicrotask(() => {
        if (enclosingDialog && !enclosingDialog.isConnected) return;
        const target = previousFocus?.isConnected
          ? previousFocus
          : document.querySelector<HTMLElement>("main h1");
        target?.focus({ preventScroll: true });
      });
    };
  }, []);

  return (
    <div
      {...props}
      ref={confirmationRef}
      aria-modal="true"
      aria-busy={busy || undefined}
      role="alertdialog"
      tabIndex={props.tabIndex ?? -1}
    >
      {children}
    </div>
  );
}

/**
 * Call in a layout effect when an action's result shows. If the control that ran it
 * is gone or became unavailable, focus moves to the result; focus elsewhere stays.
 */
export function focusResult(result: HTMLElement | null) {
  const active = document.activeElement;
  if (active && active !== document.body && !active.matches(":disabled"))
    return;
  result?.focus();
}

/**
 * Nested panels inside a record or dialog commit independently. When a result
 * removes or disables the focused button/status without changing the enclosing
 * frame, move focus to the section's result or heading instead of letting it
 * fall to document.body.
 */
export function usePreserveSectionFocus(
  shellRef: React.RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!shell) return;
    let origin: HTMLElement | null = null;
    let section: HTMLElement | null = null;
    const remember = (event: FocusEvent) => {
      const target = event.target;
      origin =
        target instanceof HTMLElement &&
        target.matches('button, [role="status"], [role="alert"]')
          ? target
          : null;
      section = origin?.closest<HTMLElement>("section, dialog") ?? null;
    };
    const observer = new MutationObserver(() => {
      if (!origin || (origin.isConnected && !origin.matches(":disabled")))
        return;
      origin = null;
      if (document.activeElement !== document.body || !shell.isConnected)
        return;
      const result =
        section?.isConnected && section !== shell.closest("dialog")
          ? (section.querySelector<HTMLElement>('[role="alert"]') ??
            section.querySelector<HTMLElement>('[role="status"]') ??
            section.querySelector<HTMLElement>("h2, h3"))
          : null;
      const target =
        result ?? shell.querySelector<HTMLElement>(".modal-head h2");
      if (target) {
        target.tabIndex = -1;
        target.focus();
      }
    });
    shell.addEventListener("focusin", remember);
    observer.observe(shell, {
      subtree: true,
      childList: true,
      attributeFilter: ["disabled"],
    });
    return () => {
      observer.disconnect();
      shell.removeEventListener("focusin", remember);
    };
  }, [shellRef]);
}
