"use client";

import {
  useEffect,
  useRef,
  useState,
  useLayoutEffect,
  type FormEvent,
} from "react";
import { arabicWebsiteSetup } from "../../lib/i18n/messages/ar/website-setup";
import { englishWebsiteSetup } from "../../lib/i18n/messages/en/website-setup";
import {
  normalizeUiErrorCode,
  uiErrorMessage,
  type UiErrorCode,
} from "../../lib/ui-error";
import setupStyles from "../settings/ConversationSetup.module.css";
import { focusFirstProblem } from "../settings/conversation-setup-ui";
import { InfoHint } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import developer from "../settings/developer/Developer.module.css";
import { CopyButton } from "../settings/developer/developer-ui";
import { privilegedStepUpHref } from "../tenant-ui";
import {
  authorizedSetup,
  enableChat,
  loadDeployment,
  parseSetup,
  readSetup,
} from "./web-chat-client";
import { installModule, type Deployment } from "./web-chat-contract";
import styles from "./WebChatSetup.module.css";

const storageKey = (hosts: Deployment) =>
  "wasalx:website-chat:" + hosts.recoveryScope;
const safeToCorrect = new Set([
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "REAUTHENTICATION_REQUIRED",
  "VALIDATION_ERROR",
  "PLAN_LIMIT_REACHED",
]);
const inputs = ["name", "brand", "welcome", "origins", "anonymous"] as const;

export type WebChatSetupProps = {
  workspaceKey: string;
  access: {
    workspaceKey: string;
    provider: "webchat";
    revision: string;
    authorized: true;
  };
  mutationHeaders: Record<string, string>;
  onStage: (input: {
    provider: "web-chat";
    name: string;
  }) => Promise<{ connectionId: string; version: number }>;
  onChanged: () => void;
};

export function WebChatSetup(props: WebChatSetupProps) {
  if (!authorizedSetup(props)) return null;
  const key = JSON.stringify([props.workspaceKey, props.access.revision]);
  return <Setup key={key} {...props} />;
}
export default WebChatSetup;

function Setup(props: WebChatSetupProps) {
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicWebsiteSetup : englishWebsiteSetup;
  const [hosts, setHosts] = useState<Deployment>();
  const [record, setRecord] = useState<ReturnType<typeof readSetup>>(null);
  const [blocked, setBlocked] = useState<"storage" | "unavailable">();
  const [error, setError] = useState<UiErrorCode>();
  const [busy, setBusy] = useState(false);
  const [fields, setFields] = useState(new Set<string>());
  const posting = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reauth = error === "REAUTHENTICATION_REQUIRED";

  useLayoutEffect(() => () => posting.current?.abort(), []);
  useLayoutEffect(() => {
    if (hosts || blocked) heading.current?.focus();
  }, [record, blocked, hosts, reauth]);
  const code = useRef<HTMLElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadDeployment(controller.signal).then(
      (config) => {
        if (controller.signal.aborted) return;
        try {
          setRecord(readSetup(storageKey(config)));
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
  }, []);

  const pending = record === "pending";
  const saved = pending ? null : record;
  const resume = saved && "connectionId" in saved ? saved : undefined;
  const snippet =
    hosts && saved && "widgetId" in saved
      ? installModule(hosts, saved.widgetId, locale)
      : null;
  const editable = hosts && !pending && !snippet && !blocked && !reauth;
  function reset() {
    try {
      if (hosts) sessionStorage.removeItem(storageKey(hosts));
      setError(undefined);
      setRecord(null);
    } catch {
      setBlocked("storage");
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting.current || !editable || !hosts) return;
    const key = storageKey(hosts);
    const form = event.currentTarget;
    const setup = parseSetup(new FormData(form), hosts, resume);
    setError(undefined);
    if (!setup.success) {
      setFields(setup.fields);
      focusFirstProblem(form);
      return;
    }
    setFields(new Set());
    const controller = new AbortController();
    posting.current = controller;
    setBusy(true);
    try {
      const widgetId = await enableChat(setup, props, key, controller.signal);
      if (controller.signal.aborted) return;
      setRecord({ widgetId });
    } catch (cause) {
      if (controller.signal.aborted) return;
      const code = normalizeUiErrorCode(cause);
      try {
        const stored = readSetup(key);
        if (stored || !safeToCorrect.has(code)) setRecord(stored ?? "pending");
      } catch {
        setBlocked("storage");
      }
      if (
        cause instanceof DOMException &&
        ["SecurityError", "QuotaExceededError"].includes(cause.name)
      )
        setBlocked("storage");
      else setError(code);
      return;
    } finally {
      posting.current = null;
      setBusy(false);
    }
    props.onChanged();
  }

  function renderField(name: (typeof inputs)[number]) {
    if (resume && name === "name") return null;
    const invalid = fields.has(name);
    const id = "website-" + name;
    const anonymous = name === "anonymous";
    const input = {
      name,
      id,
      required: name !== "welcome",
      disabled: busy,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? id + "-error" : undefined,
    };
    const required = t("common.forms.required");
    return (
      <div
        key={name}
        className={anonymous ? setupStyles.teams : setupStyles.field}
      >
        <div className={setupStyles.withIcon}>
          {anonymous && <input {...input} type="checkbox" />}
          <label htmlFor={id}>
            {m[name]}
            {input.required && <span aria-hidden="true"> {required}</span>}
          </label>
          {name === "origins" && (
            <InfoHint label={m.origins}>{m.originsHelp}</InfoHint>
          )}
          {anonymous && <InfoHint label={m.access}>{m.accessHelp}</InfoHint>}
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
          !anonymous && (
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

  const title = snippet ? m.install : resume ? m.resume : m.title;
  return (
    <form
      className={`${styles.form} ${setupStyles.screen}`}
      noValidate
      onSubmit={submit}
      aria-labelledby="website-title"
    >
      <h3 ref={heading} id="website-title" tabIndex={-1}>
        {title}
      </h3>
      <div className={setupStyles.screen}>
        {blocked ? (
          <span role="alert">{m[blocked]}</span>
        ) : !hosts ? (
          <span role="status">{t("common.status.loading")}</span>
        ) : pending ? (
          <span role="alert">{m.unknown}</span>
        ) : snippet ? (
          <>
            <span>{m.files}</span>
            <pre dir="ltr" className={developer.code}>
              <code ref={code}>{snippet}</code>
            </pre>
            <details>
              <summary>{m.more}</summary>
              {m.requirements}
            </details>
          </>
        ) : (
          !reauth && inputs.map(renderField)
        )}
        {error && !blocked && !pending && (
          <span role="alert" className="field-error">
            {uiErrorMessage(locale, error)}
          </span>
        )}
        {reauth && !pending && (
          <a href={privilegedStepUpHref("/app?view=connections")}>
            {t("tenant.support.actions.reauthenticate")}
          </a>
        )}
      </div>
      <div className={setupStyles.actions}>
        {snippet && !blocked && <Button onClick={reset}>{m.another}</Button>}
        {snippet && !blocked && <CopyButton source={code} value={snippet} />}
        {editable && (
          <Button type="submit" loading={busy} variant="primary">
            {m.enable}
          </Button>
        )}
      </div>
    </form>
  );
}
