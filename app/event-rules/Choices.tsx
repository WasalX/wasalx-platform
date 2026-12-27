"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button, type ButtonVariant } from "../design-system/primitives.tsx";
import { MarketingIcon } from "../MarketingIcon.tsx";
import styles from "./EventRules.module.css";

/** A button that opens a short list; choosing an entry does it at once. */
export function Choices({
  align = "start",
  disabled = false,
  id,
  label,
  onChoose,
  options,
  variant,
}: {
  align?: "start" | "end";
  disabled?: boolean;
  id?: string;
  label: string;
  onChoose: (value: string) => void;
  options: readonly { value: string; label: string }[];
  variant?: ButtonVariant;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useId();
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !root.current?.contains(event.target))
        setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      root.current?.querySelector("button")?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return (
    <div className={styles.choices} data-align={align} ref={root}>
      <Button
        aria-controls={open ? list : undefined}
        aria-expanded={open}
        disabled={disabled || !options.length}
        id={id}
        onClick={() => setOpen(!open)}
        variant={variant}
      >
        <span className={styles.buttonLabel}>
          <MarketingIcon name="plus" />
          {label}
        </span>
      </Button>
      {open ? (
        <div
          aria-label={label}
          className={styles.choiceList}
          id={list}
          role="group"
        >
          {options.map((option) => (
            <button
              key={option.value}
              onClick={() => {
                setOpen(false);
                if (root.current?.contains(document.activeElement))
                  root.current.querySelector("button")?.focus();
                onChoose(option.value);
              }}
              type="button"
            >
              {option.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
