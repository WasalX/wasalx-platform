"use client";

import {
  useId,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { formatNumber } from "../../lib/i18n/format";
import { IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ActionMenu } from "./ActionMenu";
import type { ComposerProps } from "./contracts";
import { composerKeyAction, FINE_POINTER } from "./piece-logic";
import styles from "./Composer.module.css";

/** The remaining length shows only when the limit is near. */
const COUNT_FROM = 100;

// A press on these buttons leaves the cursor, and the phone keyboard, in the text.
const keepFocus = (event: ReactMouseEvent) => event.preventDefault();

export function Composer({
  above,
  attachTool,
  blockedReason,
  busy,
  canSend,
  disabled,
  id,
  inputRef,
  label,
  maxLength,
  mode,
  noteOpen = false,
  onChange,
  onModeChange,
  onSubmit,
  placeholder,
  quickTool,
  replacement,
  replyDisabled,
  sendMenu,
  tools,
  value,
  voiceTool,
}: ComposerProps) {
  const { locale, t } = useI18n();
  const reasonId = useId();
  const menuId = useId();
  const trayId = useId();
  const addRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  // Phones hide the small arrow beside Send; there the menu belongs to the add button.
  const [sendMenuButton] = useState<RefObject<HTMLElement | null>>(() => ({
    get current() {
      return caretRef.current?.getClientRects().length
        ? caretRef.current
        : addRef.current;
    },
  }));
  const [trayOpen, setTrayOpen] = useState(false);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);

  const note = mode === "note";
  const ready = canSend && !busy && !disabled;
  const recording = replacement !== undefined && replacement !== null;
  const canNote = Boolean(onModeChange) && !note;
  const hasTray = Boolean(attachTool || tools || canNote);
  const left = maxLength === undefined ? Infinity : maxLength - value.length;
  const sendLabel = t(
    busy
      ? "conversationPieces.composer.sending"
      : note
        ? "conversationPieces.composer.addNote"
        : "conversationPieces.composer.send",
  );
  const switchMode = (next: "reply" | "note", toText: boolean) => {
    // The field may be closed for one mode only, so it changes before it takes the focus.
    flushSync(() => onModeChange?.(next));
    if (toText) boxRef.current?.querySelector("textarea")?.focus();
  };
  const send = () => {
    if (ready) onSubmit();
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    const action = composerKeyAction(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
      },
      window.matchMedia(FINE_POINTER).matches,
    );
    if (action !== "send" && action !== "shortcut") return;
    event.preventDefault();
    // A held key must not send twice.
    if (event.repeat || !ready) return;
    const quick =
      action === "shortcut"
        ? sendMenu?.find(
            (item) => item.shortcut === "mod+enter" && !item.disabled,
          )
        : undefined;
    if (quick) quick.onSelect();
    else onSubmit();
  };

  return (
    <div className={styles.composer}>
      {above ? <div className={styles.above}>{above}</div> : null}
      {recording ? (
        <div className={`${styles.box} ${styles.replacement}`}>
          {replacement}
        </div>
      ) : null}
      {/* While recording the controls stay mounted, because the recorder lives in one of them. */}
      <div
        className={styles.box}
        data-empty={!canSend && !busy && value.trim() === "" ? "" : undefined}
        data-mode={mode}
        data-voice={voiceTool ? "" : undefined}
        hidden={recording}
        ref={boxRef}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !trayOpen) return;
          event.stopPropagation();
          setTrayOpen(false);
          addRef.current?.focus();
        }}
        role="presentation"
      >
        {hasTray ? (
          <button
            aria-controls={trayId}
            aria-expanded={trayOpen}
            aria-label={t(
              trayOpen
                ? "conversationPieces.composer.closeAdd"
                : "conversationPieces.composer.add",
            )}
            className={styles.add}
            disabled={disabled && !noteOpen}
            onClick={() => setTrayOpen(!trayOpen)}
            onMouseDown={keepFocus}
            ref={addRef}
            type="button"
          >
            <MarketingIcon name="plus" />
          </button>
        ) : null}
        <div className={styles.field}>
          {note && onModeChange ? (
            <div className={styles.noteHead}>
              <MarketingIcon name="lock" />
              <span>{t("conversationPieces.composer.teamOnly")}</span>
              {replyDisabled ? null : (
                <IconButton
                  disabled={busy}
                  icon="close"
                  label={t("conversationPieces.composer.backToReply")}
                  onClick={() => switchMode("reply", true)}
                />
              )}
            </div>
          ) : null}
          <div className={styles.grow} data-value={value || placeholder}>
            <textarea
              aria-describedby={blockedReason ? reasonId : undefined}
              aria-label={label}
              // An empty field keeps the page direction, so the placeholder reads the right way round.
              dir={value ? "auto" : undefined}
              disabled={disabled}
              id={id}
              maxLength={maxLength}
              onChange={(event) => onChange(event.target.value)}
              onFocus={() => setTrayOpen(false)}
              onKeyDown={onKeyDown}
              placeholder={placeholder}
              readOnly={busy}
              ref={inputRef}
              rows={1}
              value={value}
            />
          </div>
          {quickTool ? <div className={styles.quick}>{quickTool}</div> : null}
        </div>
        {onModeChange ? (
          <div
            aria-label={t("conversationPieces.composer.mode")}
            className={styles.modes}
            role="group"
          >
            {(["reply", "note"] as const).map((option) => (
              <button
                aria-pressed={mode === option}
                disabled={
                  busy ||
                  (disabled && !(noteOpen && option === "note")) ||
                  (option === "reply" && replyDisabled)
                }
                key={option}
                onClick={(event) =>
                  // After a mouse click the next thing is typing; keys stay on the choice.
                  switchMode(option, event.detail > 0)
                }
                type="button"
              >
                {t(`conversationPieces.composer.${option}`)}
              </button>
            ))}
          </div>
        ) : null}
        {hasTray ? (
          <div
            className={styles.tools}
            data-open={trayOpen || undefined}
            id={trayId}
            onClick={(event) => {
              // A tool that opens its own panel keeps the tray, because the panel lives in it.
              const button = (event.target as Element).closest("button, label");
              if (button && !button.hasAttribute("aria-expanded"))
                setTrayOpen(false);
            }}
            role="presentation"
          >
            <span className={styles.attach}>{attachTool}</span>
            <span className={styles.more}>
              {tools}
              {canNote ? (
                <IconButton
                  className={styles.phoneOnly}
                  disabled={busy || (disabled && !noteOpen)}
                  icon="lock"
                  label={t("conversationPieces.composer.note")}
                  onClick={() => switchMode("note", true)}
                />
              ) : null}
              {ready && sendMenu?.length ? (
                <IconButton
                  className={styles.phoneOnly}
                  icon="send"
                  label={t("conversationPieces.composer.sendOptions")}
                  onClick={() => setSendMenuOpen(true)}
                />
              ) : null}
            </span>
          </div>
        ) : null}
        {voiceTool ? <div className={styles.voice}>{voiceTool}</div> : null}
        <span className={styles.send}>
          <button
            aria-busy={busy || undefined}
            aria-describedby={blockedReason ? reasonId : undefined}
            aria-disabled={!ready || undefined}
            aria-label={sendLabel}
            onClick={send}
            onMouseDown={keepFocus}
            type="button"
          >
            <span>
              {t(
                note
                  ? "conversationPieces.composer.addNote"
                  : "conversationPieces.composer.send",
              )}
            </span>
            {busy ? (
              <i aria-hidden="true" className="wx-spinner" />
            ) : (
              <MarketingIcon name="send" />
            )}
          </button>
          {sendMenu?.length ? (
            <button
              aria-controls={sendMenuOpen ? menuId : undefined}
              aria-disabled={!ready || undefined}
              aria-expanded={sendMenuOpen}
              aria-haspopup="menu"
              aria-label={t("conversationPieces.composer.sendOptions")}
              className={styles.caret}
              ref={caretRef}
              onClick={() => {
                if (ready) setSendMenuOpen(true);
              }}
              title={t("conversationPieces.composer.sendOptions")}
              type="button"
            >
              <MarketingIcon name="chevrondown" />
            </button>
          ) : null}
        </span>
      </div>
      <div className={styles.foot}>
        {/* Always there, so a reason that appears is also read out. */}
        <div className={styles.reason} id={reasonId} role="status">
          {blockedReason ? (
            <>
              <MarketingIcon name="alert" />
              <span>{blockedReason}</span>
            </>
          ) : null}
        </div>
        {left <= COUNT_FROM ? (
          <span className={styles.count}>
            {t("conversationPieces.composer.charactersLeft", {
              count: formatNumber(left, locale),
            })}
          </span>
        ) : null}
      </div>
      {sendMenuOpen && sendMenu ? (
        <ActionMenu
          actions={[
            {
              id: "send",
              icon: "send",
              label: sendLabel,
              shortcut: "enter",
              onSelect: onSubmit,
            },
            ...sendMenu,
          ]}
          alignEnd
          anchorRef={sendMenuButton}
          id={menuId}
          label={t("conversationPieces.composer.sendOptions")}
          onClose={() => setSendMenuOpen(false)}
        />
      ) : null}
    </div>
  );
}
