"use client";

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { PHONE, placePanel } from "./piece-logic";
import styles from "./AnchoredLayer.module.css";

/**
 * A panel beside its button on desktop and a bottom sheet on phones. It covers the
 * screen in the browser's top layer, so nothing clips it, nothing moves, and a press
 * outside only closes it. Render it while it is open.
 */
export function AnchoredLayer({
  alignEnd = false,
  anchorRef,
  children,
  onClose,
}: {
  alignEnd?: boolean;
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  /** Focus is already back on the button when this runs. */
  onClose: () => void;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // The press that opened the layer may end over it; that release must do nothing.
  const pressedInside = useRef<EventTarget | null>(null);

  useLayoutEffect(() => {
    const layer = layerRef.current!;
    const panel = panelRef.current!;
    layer.showPopover?.();
    const place = () => {
      const anchor = anchorRef.current;
      if (!anchor || window.matchMedia(PHONE).matches) {
        panel.style.removeProperty("left");
        panel.style.removeProperty("top");
        return;
      }
      const position = placePanel(
        anchor.getBoundingClientRect(),
        { width: panel.offsetWidth, height: panel.offsetHeight },
        { width: window.innerWidth, height: window.innerHeight },
        { alignEnd, rtl: getComputedStyle(anchor).direction === "rtl" },
      );
      panel.style.left = `${position.left}px`;
      panel.style.top = `${position.top}px`;
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [alignEnd, anchorRef]);

  const close = () => {
    anchorRef.current?.focus({ preventScroll: true });
    onClose();
  };

  return (
    // The keys and presses below belong to the controls inside; the layer itself is not a control.
    <div
      className={styles.layer}
      onClick={(event) => {
        event.stopPropagation();
        if (
          event.target === layerRef.current &&
          pressedInside.current === layerRef.current
        )
          close();
      }}
      onClickCapture={(event) => {
        if (event.detail > 0 && !pressedInside.current) event.stopPropagation();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key !== "Escape" && event.key !== "Tab") return;
        if (event.key === "Escape") event.preventDefault();
        close();
      }}
      onPointerDown={(event) => {
        event.stopPropagation();
        pressedInside.current = event.target;
      }}
      popover="manual"
      ref={layerRef}
      role="presentation"
    >
      <div className={styles.panel} ref={panelRef}>
        {children}
      </div>
    </div>
  );
}

/** Focuses the first control of a layer once the layer is on screen. */
export function useFocusOnOpen(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    ref.current
      ?.querySelector<HTMLElement>('button[tabindex="0"], button')
      ?.focus({ preventScroll: true });
  }, [ref]);
}

/** For shared buttons that take no ref: put `holder` on a span around the button. */
export function useHeldButton() {
  const holder = useRef<HTMLSpanElement>(null);
  const [button] = useState<RefObject<HTMLElement | null>>(() => ({
    get current() {
      return holder.current?.querySelector("button") ?? null;
    },
  }));
  return { button, holder };
}
