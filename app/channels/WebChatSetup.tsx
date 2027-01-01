"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { arabicWebsiteSetup } from "../../lib/i18n/messages/ar/website-setup";
import { englishWebsiteSetup } from "../../lib/i18n/messages/en/website-setup";
import {
  normalizeUiErrorCode,
  uiErrorMessage,
  type UiErrorCode,
} from "../../lib/ui-error";
import { focusFirstProblem } from "../settings/conversation-setup-ui";
import { IconButton, InfoHint } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { CopyButton } from "../settings/developer/developer-ui";
import { privilegedStepUpHref } from "../tenant-ui";
import {
  enableChat,
  loadDeployment,
  parseSetup,
  readSetup,
} from "./web-chat-client";
import { installModule, type Deployment } from "./web-chat-contract";
import styles from "./WebChatSetup.module.css";

const inputs = ["name", "brand", "welcome", "origins", "anonymous"] as const;

export type WebsiteSetupProps = {
  scope: string;
  mutationHeaders: Record<string, string>;
};

export default function WebChatSetup({
  scope,
  mutationHeaders,
  close,
}: WebsiteSetupProps & { close: () => void }) {
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicWebsiteSetup : englishWebsiteSetup;
  const key = "wasalx:website-chat:" + scope;
  const [hosts, setHosts] = useState<Deployment>();
  const [record, setRecord] = useState<ReturnType<typeof readSetup>>(null);
  const [blocked, setBlocked] = useState<"storage" | "unavailable">();
  const [error, setError] = useState<UiErrorCode>();
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState(new Set<string>());
  const posting = useRef(false);
  const code = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadDeployment(controller.signal).then(
      (config) => {
        if (controller.signal.aborted) return;
        try {
          setRecord(readSetup(key));
          setHosts(config);
        } catch {
          setBlocked("storage");
        }
      },
      () => {
        if (!controller.signal.aborted) setBlocked("unavailable");
      },
    );
    return () => controller.abort();
  }, [key]);

  const pending = record === "pending";
  const snippet =
    hosts && record && record !== "pending"
      ? installModule(hosts, record.widgetId, locale)
      : null;
  const editable = hosts && !record && !blocked;
  function reset() {
    try {
      sessionStorage.removeItem(key);
      setError(undefined);
      setRecord(null);
    } catch {
      setBlocked("storage");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting.current || !editable || !hosts) return;
    const form = event.currentTarget;
    const setup = parseSetup(new FormData(form), hosts);
    setError(undefined);
    if (!setup.success) {
      setFields(setup.fields);
      focusFirstProblem(form);
      return;
    }
    setFields(new Set());
    posting.current = true;
    setBusy(true);
    try {
      setRecord({ widgetId: await enableChat(setup, mutationHeaders, key) });
    } catch (cause) {
      try {
        setRecord(readSetup(key));
      } catch {
        setBlocked("storage");
      }
      if (
        cause instanceof DOMException &&
        ["SecurityError", "QuotaExceededError"].includes(cause.name)
      )
        setBlocked("storage");
      else setError(normalizeUiErrorCode(cause));
    } finally {
      posting.current = false;
      setBusy(false);
    }
  }

  function renderField(name: (typeof inputs)[number]) {
    const invalid = fields.has(name);
    const id = "website-" + name;
    const input = {
      name,
      id,
      required: name !== "welcome",
      disabled: busy,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? id + "-error" : undefined,
    };
    const label = (
      <label htmlFor={id}>
        {m[name]}
        {input.required && (
          <span aria-hidden="true"> {t("common.forms.required")}</span>
        )}
      </label>
    );
    return (
      <div key={name} className={styles.field}>
        <div className={styles.label}>
          {name === "anonymous" && <input {...input} type="checkbox" />}
          {label}
          {name === "origins" && (
            <InfoHint label={m.origins}>{m.originsHelp}</InfoHint>
          )}
          {name === "anonymous" && (
            <InfoHint label={m.access}>{m.accessHelp}</InfoHint>
          )}
        </div>
        {name === "origins" ? (
          <textarea
            {...input}
            dir="ltr"
            rows={2}
            spellCheck={false}
            placeholder={m.example}
          />
        ) : (
          name !== "anonymous" && (
            <input
              {...input}
              dir="auto"
              placeholder={name === "welcome" ? m.defaultGreeting : undefined}
            />
          )
        )}
        {invalid && (
          <span className="field-error" id={id + "-error"}>
            {m[`${name}Error`]}
          </span>
        )}
      </div>
    );
  }

  const title = snippet ? m.install : m.title;
  const reauth = error === "REAUTHENTICATION_REQUIRED";
  return (
    <ModalDialog
      close={() => {
        if (!busy) close();
      }}
      className="modal-backdrop"
      aria-labelledby="website-title"
      focusVersion={blocked ?? record ?? Boolean(hosts)}
    >
      <form className="modal" noValidate onSubmit={submit}>
        <div className="modal-head">
          <h2 id="website-title" tabIndex={-1} data-modal-initial-focus>
            {title}
          </h2>
          <IconButton
            icon="close"
            label={t("common.actions.close")}
            disabled={busy}
            onClick={close}
          />
        </div>
        <div className={styles.body}>
          {blocked ? (
            <span role="alert">{m[blocked]}</span>
          ) : !hosts ? (
            <span role="status">{t("common.status.loading")}</span>
          ) : pending ? (
            <span role="alert">{m.unknown}</span>
          ) : snippet ? (
            <>
              <span>{m.files}</span>
              <pre dir="ltr" className={styles.code}>
                <code ref={code}>{snippet}</code>
              </pre>
              <details>
                <summary>{m.more}</summary>
                {m.requirements}
              </details>
            </>
          ) : (
            inputs.map(renderField)
          )}
          {error && !blocked && (!pending || reauth) && (
            <span role="alert" className="field-error">
              {uiErrorMessage(locale, error)}
            </span>
          )}
          {reauth && (
            <a href={privilegedStepUpHref("/app?view=connections")}>
              {t("tenant.support.actions.reauthenticate")}
            </a>
          )}
        </div>
        <div className="modal-actions">
          {record && !blocked && (
            <Button onClick={reset}>{pending ? m.checked : m.another}</Button>
          )}
          {snippet && !blocked && <CopyButton source={code} value={snippet} />}
          {editable && (
            <Button type="submit" loading={busy} variant="primary">
              {m.enable}
            </Button>
          )}
        </div>
      </form>
    </ModalDialog>
  );
}
