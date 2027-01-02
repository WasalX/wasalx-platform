"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { channelText } from "../../lib/channels-catalog";
import { arabicSlackTelegram } from "../../lib/i18n/messages/ar/slack-telegram-setup";
import { englishSlackTelegram } from "../../lib/i18n/messages/en/slack-telegram-setup";
import { useI18n } from "../I18nProvider";
import { focusResult, usePreserveSectionFocus } from "../ModalDialog";
import { SectionHead } from "../design-system/kit";
import {
  Button,
  StatusBadge,
  type StatusTone,
} from "../design-system/primitives";
import type { BoundSetup } from "./slack-telegram-setup";
import styles from "./SlackTelegramEditor.module.css";

const tones = {
  verified: "success",
  degraded: "warning",
  revoked: "danger",
  unknown: "neutral",
  missing: "warning",
  mismatch: "danger",
  failed: "danger",
} satisfies Record<string, StatusTone>;

function clear(input: HTMLInputElement | null) {
  if (input) input.value = "";
}

type Props = { binding: BoundSetup; onChanged: () => void };

export function SlackTelegramEditor(props: Props) {
  const shell = useRef<HTMLElement>(null);
  const heading = useId();
  const { workspaceKey, provider, revision } = props.binding.target;
  usePreserveSectionFocus(shell);
  return (
    <section ref={shell} className={styles.editor} aria-labelledby={heading}>
      <Editor
        key={JSON.stringify([
          workspaceKey,
          provider,
          revision,
          props.binding.current(),
        ])}
        {...props}
        heading={heading}
      />
    </section>
  );
}

function Editor({ binding, onChanged, heading }: Props & { heading: string }) {
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicSlackTelegram : englishSlackTelegram;
  const telegram = binding.target.provider === "telegram";
  const field = useId();
  const status = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState<"submit" | "check" | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const view = binding.read();
  const phase = busy === "submit" && binding.current() ? "setup" : view.phase;
  const setup = phase === "setup" || phase === "invalidToken";
  const check =
    phase === "pending" || phase === "uncertain" || phase === "diagnostics";
  const returnFocus = useRef(false);

  useLayoutEffect(() => {
    const control = input.current;
    return () => {
      clear(control);
      request.current?.abort();
      request.current = null;
    };
  }, [binding]);

  useLayoutEffect(() => {
    if (invalid && input.current?.form?.contains(document.activeElement))
      input.current.focus();
    if (!busy && returnFocus.current) {
      focusResult(status.current);
      returnFocus.current = false;
    }
  }, [busy, invalid]);

  function cancel() {
    clear(input.current);
    request.current?.abort();
    request.current = null;
    setBusy(null);
    setInvalid(false);
    if (!busy) input.current?.focus();
  }

  function run(action: "submit" | "check") {
    if (request.current) return;
    returnFocus.current = document.activeElement === input.current;
    const controller = new AbortController();
    request.current = controller;
    const signal = controller.signal;
    setInvalid(false);
    setRefreshFailed(false);
    setBusy(action);
    const task = action === "submit" ? submit(signal) : binding.refresh(signal);
    void Promise.resolve(task).then(
      () => finish(false),
      () => finish(true),
    );

    function finish(failed: boolean) {
      if (signal.aborted) return;
      request.current = null;
      setBusy(null);
      const result = binding.read().phase;
      if (result === "invalidToken") {
        setInvalid(true);
        if (input.current?.form?.contains(document.activeElement))
          input.current.focus();
      }
      if (action === "check") setRefreshFailed(failed);
      if (
        !failed &&
        binding.current() &&
        (action === "check" || result === "pending")
      )
        onChanged();
    }
  }

  // Never carry the credential into state, a named form field or an async closure.
  function submit(signal: AbortSignal) {
    const token = input.current?.value;
    clear(input.current);
    return binding.submit(signal, token);
  }

  function fact(label: string, value: keyof typeof tones) {
    return (
      <div>
        <dt>{label}</dt>
        <dd>
          <StatusBadge tone={tones[value]}>{m[value]}</StatusBadge>
        </dd>
      </div>
    );
  }

  function escape(event: KeyboardEvent<HTMLElement>) {
    if (event.key === "Escape" && (busy || (setup && telegram))) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
    }
  }

  return (
    <>
      <SectionHead
        id={heading}
        title={channelText[locale](
          telegram ? "channels.type.TELEGRAM" : "channels.type.SLACK",
        )}
      />
      <div ref={status} role="status" aria-atomic="true" tabIndex={-1}>
        {refreshFailed ? (
          <span className="field-error">{m.refreshFailed}</span>
        ) : view.phase === "diagnostics" && !busy ? (
          <dl className={styles.facts}>
            {fact(
              telegram ? m.telegramAccess : m.slackAccess,
              view.access === "denied" ? "revoked" : view.access,
            )}
            {fact(telegram ? m.telegramWebhook : m.slackWebhook, view.webhook)}
          </dl>
        ) : (
          phase !== "setup" &&
          phase !== "invalidToken" &&
          phase !== "diagnostics" &&
          m[phase]
        )}
      </div>
      {setup && (
        <form
          noValidate
          autoComplete="off"
          aria-labelledby={heading}
          onSubmit={(event) => {
            event.preventDefault();
            run("submit");
          }}
        >
          {telegram && (
            <div className={styles.field}>
              <label htmlFor={field}>
                {m.token}{" "}
                <span aria-hidden="true">{t("common.forms.required")}</span>
              </label>
              <input
                id={field}
                ref={input}
                onKeyDown={escape}
                type="password"
                dir="ltr"
                required
                readOnly={!!busy}
                autoComplete="off"
                spellCheck={false}
                autoCapitalize="none"
                aria-invalid={invalid || undefined}
                aria-describedby={invalid ? field + "-error" : field + "-hint"}
                onInput={() => setInvalid(false)}
              />
              {invalid ? (
                <small id={field + "-error"} className="field-error">
                  {m.invalidToken}
                </small>
              ) : (
                <small id={field + "-hint"}>{m.hint}</small>
              )}
            </div>
          )}
          <div className="wx-card-actions">
            <Button
              onKeyDown={escape}
              type="submit"
              variant="primary"
              loading={busy === "submit"}
            >
              {telegram ? m.connect : m.authorize}
            </Button>
            {(telegram || busy) && (
              <Button onKeyDown={escape} onClick={cancel}>
                {t("common.actions.cancel")}
              </Button>
            )}
          </div>
        </form>
      )}
      {check && (
        <div className="wx-card-actions">
          <Button
            onKeyDown={escape}
            loading={busy === "check"}
            onClick={() => run("check")}
          >
            {m.check}
          </Button>
          {busy && (
            <Button onKeyDown={escape} onClick={cancel}>
              {t("common.actions.cancel")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
