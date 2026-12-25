"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import type { HUES } from "../design-system/kit.tsx";
import { Choices } from "./Choices.tsx";
import styles from "./EventRules.module.css";

type Detail = { key: string; label: string };
const token = /\{\{([a-z][a-z0-9_.-]{0,127})\}\}/gu;
const hue = (key: string): (typeof HUES)[number] =>
  key === "case.reference"
    ? "sky"
    : key.startsWith("case.")
      ? "violet"
      : key.startsWith("group.")
        ? "teal"
        : "amber";

/** Splits a stored template into plain text and the details it names. */
export function templateParts(text: string, known: (key: string) => boolean) {
  const parts: { text: string; key?: string }[] = [];
  let from = 0;
  for (const match of text.matchAll(token)) {
    if (!known(match[1]!)) continue;
    if (match.index > from) parts.push({ text: text.slice(from, match.index) });
    parts.push({ text: match[0], key: match[1] });
    from = match.index + match[0].length;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

function serialize(node: Node): string {
  if (node instanceof Text) return node.data;
  if (!(node instanceof Element) && !(node instanceof DocumentFragment))
    return "";
  if (node instanceof HTMLElement && node.dataset.detail)
    return `{{${node.dataset.detail}}}`;
  if (node instanceof HTMLBRElement) return "\n";
  return [...node.childNodes].map(serialize).join("");
}

/** Message text where every detail, such as the case number, is one solid tag instead of code. */
export function MessageText({
  addLabel,
  describedBy,
  details,
  disabled,
  id,
  label,
  offered,
  onChange,
  value,
}: {
  addLabel: string;
  describedBy?: string;
  /** Every detail this event has; stored text may use any of them. */
  details: readonly Detail[];
  disabled: boolean;
  id: string;
  label: string;
  /** The details the menu offers. */
  offered: readonly Detail[];
  onChange: (value: string) => void;
  value: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const shown = useRef<string | null>(null);
  const caret = useRef<Range | null>(null);

  function content(text: string) {
    const fragment = document.createDocumentFragment();
    const labels = new Map(details.map((detail) => [detail.key, detail.label]));
    for (const part of templateParts(text, (key) => labels.has(key))) {
      if (!part.key) {
        fragment.append(part.text);
        continue;
      }
      const tag = document.createElement("span");
      tag.contentEditable = "false";
      tag.dataset.detail = part.key;
      tag.dataset.hue = hue(part.key);
      tag.className = styles.detail!;
      tag.textContent = labels.get(part.key)!;
      fragment.append(tag);
    }
    return fragment;
  }

  const labels = details.map((detail) => detail.label).join("\n");
  const drawn = useRef("");
  useLayoutEffect(() => {
    // Typing already changed the box; redraw only for a value or language from outside.
    if (shown.current === value && drawn.current === labels) return;
    shown.current = value;
    drawn.current = labels;
    caret.current = null;
    box.current?.replaceChildren(content(value));
  });

  useEffect(() => {
    const remember = () => {
      const selection = document.getSelection();
      if (!selection?.rangeCount) return;
      const range = selection.getRangeAt(0);
      if (box.current?.contains(range.commonAncestorContainer))
        caret.current = range.cloneRange();
    };
    document.addEventListener("selectionchange", remember);
    return () => document.removeEventListener("selectionchange", remember);
  }, []);

  function placeCaretAfter(node: Node) {
    const range = document.createRange();
    range.setStartAfter(node);
    range.collapse(true);
    const selection = document.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    caret.current = range;
  }

  function publish() {
    // Spaces and line breaks around the message are never sent.
    const text = serialize(box.current!).replaceAll("\r", "").trim();
    shown.current = text;
    onChange(text);
  }

  function typed() {
    const known = new Set(details.map((detail) => detail.key));
    for (const node of [...box.current!.childNodes]) {
      if (!(node instanceof Text)) continue;
      if (!templateParts(node.data, (key) => known.has(key)).some((p) => p.key))
        continue;
      const fragment = content(node.data);
      const last = fragment.lastChild!;
      node.replaceWith(fragment);
      placeCaretAfter(last);
    }
    publish();
  }

  function insert(key: string) {
    const root = box.current!;
    let range = caret.current;
    if (!range || !root.contains(range.commonAncestorContainer)) {
      range = document.createRange();
      range.selectNodeContents(root);
      range.collapse(false);
    }
    root.focus();
    range.deleteContents();
    const tag = content(`{{${key}}}`).firstChild!;
    range.insertNode(tag);
    placeCaretAfter(tag);
    publish();
  }

  function copy(event: React.ClipboardEvent, cut: boolean) {
    const selection = document.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    event.clipboardData.setData("text/plain", serialize(range.cloneContents()));
    event.preventDefault();
    if (!cut || disabled) return;
    range.deleteContents();
    publish();
  }

  return (
    <div className={styles.field}>
      <span className={styles.label} id={`${id}-label`}>
        {label}
      </span>
      <div
        aria-describedby={describedBy}
        aria-disabled={disabled || undefined}
        aria-labelledby={`${id}-label`}
        aria-multiline="true"
        aria-required="true"
        className={styles.message}
        contentEditable={disabled ? false : "plaintext-only"}
        dir="auto"
        id={id}
        onCopy={(event) => copy(event, false)}
        onCut={(event) => copy(event, true)}
        onInput={typed}
        ref={box}
        role="textbox"
        suppressContentEditableWarning
        tabIndex={0}
      />
      {disabled ? null : (
        <Choices
          label={addLabel}
          onChoose={insert}
          options={offered.map((detail) => ({
            value: detail.key,
            label: detail.label,
          }))}
        />
      )}
    </div>
  );
}
