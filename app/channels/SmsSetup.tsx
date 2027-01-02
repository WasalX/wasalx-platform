"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { arabicSmsSetup } from "../../lib/i18n/messages/ar/sms-setup";
import { englishSmsSetup } from "../../lib/i18n/messages/en/sms-setup";
import {
  normalizeUiErrorCode,
  uiErrorMessage,
  type UiErrorCode,
} from "../../lib/ui-error";
import { SMS_PROVIDER_IDS } from "../../packages/core/src/sms";
import { InfoHint } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import setup from "../settings/ConversationSetup.module.css";
import { focusFirstProblem } from "../settings/conversation-setup-ui";
import { privilegedStepUpHref } from "../tenant-ui";
import {
  authorized,
  parseSmsForm,
  secretFields,
  stageReceipt,
  submitSms,
  type Field,
  type SmsSetupProps,
  type SmsStageInput,
} from "./sms-setup";
import styles from "./SmsSetup.module.css";

export type { SmsSetupProps, SmsStageInput };
export function SmsSetup(props: SmsSetupProps) {
  if (!authorized(props)) return null;
  return (
    <Editor
      key={JSON.stringify([props.workspaceKey, props.access.revision])}
      {...props}
    />
  );
}
export default SmsSetup;

function Editor(props: SmsSetupProps) {
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicSmsSetup : englishSmsSetup;
  const prefix = useId();
  const { twilio, vonage, unifonic } = SMS_PROVIDER_IDS;
  const carriers = [
    { id: twilio, name: m.twilio },
    { id: vonage, name: m.vonage },
    { id: unifonic, name: m.unifonic },
  ];
  const [provider, setProvider] = useState<string>(twilio);
  const [signed, setSigned] = useState(false);
  const [fields, setFields] = useState(new Set<Field>());
  const [pending, setPending] = useState<SmsStageInput>();
  const [recovered, setRecovered] =
    useState<ReturnType<typeof stageReceipt.parse>>();
  const [error, setError] = useState<UiErrorCode>();
  const [result, setResult] = useState<"active" | "uncertain">();
  const [busy, setBusy] = useState(false);
  const posting = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => () => posting.current?.abort(), []);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, [pending, result, recovered]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (posting.current || result || !authorized(props)) return;
    const form = event.currentTarget;
    setError(undefined);
    const controller = new AbortController();
    const { signal } = controller;
    posting.current = controller;
    setBusy(true);
    try {
      if (pending) {
        try {
          const receipt = stageReceipt.parse(await props.onRecover(pending));
          if (signal.aborted) return;
          setRecovered(receipt);
          setPending(undefined);
        } catch (cause) {
          if (!signal.aborted) setError(normalizeUiErrorCode(cause));
        }
        return;
      }
      const parsed = parseSmsForm(new FormData(form), provider);
      if ("fields" in parsed) {
        setFields(parsed.fields);
        focusFirstProblem(form);
        return;
      }
      setFields(new Set());
      for (const field of form.querySelectorAll<HTMLInputElement>(
        'input[type="password"]',
      ))
        field.value = "";
      form.querySelector<HTMLButtonElement>('button[type="submit"]')?.focus();
      const outcome = await submitSms(props, parsed, recovered, signal);
      if (signal.aborted || !outcome) return;
      if (outcome.phase === "lost") setPending(outcome.input);
      else if (outcome.phase === "rejected") setError(outcome.code);
      else {
        setResult(outcome.phase);
        props.onChanged();
      }
    } finally {
      posting.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  function field(name: Field, label = m[name], hint?: string) {
    const id = prefix + name;
    const invalid = fields.has(name);
    const secret = secretFields.includes(name);
    const input = {
      id,
      name,
      required: name !== "keywords",
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? id + "-error" : undefined,
      autoComplete: secret ? "new-password" : "off",
      spellCheck: false,
    };
    return (
      <div className={setup.field}>
        <div className={setup.withIcon}>
          <label htmlFor={id}>
            {label}
            {input.required && (
              <span aria-hidden="true"> {t("common.forms.required")}</span>
            )}
          </label>
          {hint && <InfoHint label={label}>{hint}</InfoHint>}
        </div>
        {name === "keywords" ? (
          <textarea {...input} dir="auto" rows={2} />
        ) : (
          <input
            {...input}
            dir={name === "name" ? "auto" : "ltr"}
            type={secret ? "password" : name === "sender" ? "tel" : "text"}
            readOnly={name === "name" && !!recovered}
          />
        )}
        {invalid && (
          <span className="field-error" id={id + "-error"}>
            {name === "hmacKey" && provider === vonage
              ? m.vonageError
              : name === "hmacKey" && provider === unifonic
                ? m.reportError
                : m[`${name}Error`]}
          </span>
        )}
      </div>
    );
  }
  return (
    <form
      className={styles.form}
      noValidate
      autoComplete="off"
      method="post"
      aria-labelledby={prefix}
      onSubmit={submit}
    >
      <h3 ref={heading} id={prefix} tabIndex={-1}>
        {result ? m[result] : m.title}
      </h3>
      {!result && (
        <>
          {pending && <span role="alert">{m.lost}</span>}
          {recovered && <span role="status">{m.recovered}</span>}
          <fieldset
            className={styles.grid}
            disabled={busy || !!pending}
            hidden={!!pending}
          >
            <div className={setup.field}>
              <label htmlFor={prefix + "provider"}>{m.provider}</label>
              <select
                id={prefix + "provider"}
                value={provider}
                disabled={!!recovered}
                onChange={(e) => {
                  setProvider(e.target.value);
                  setSigned(false);
                  setFields(new Set());
                  setError(undefined);
                }}
              >
                {carriers.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
            {field("name")}
            <div key={provider} className={styles.group}>
              {field("sender", m.sender, m.senderHint)}
              {provider === twilio && (
                <>
                  {field("accountSid")}
                  {field("token")}
                  <div className={setup.field}>
                    <label htmlFor={prefix + "algorithm"}>{m.algorithm}</label>
                    <select
                      id={prefix + "algorithm"}
                      name="algorithm"
                      onChange={(e) => setSigned(!!e.target.value)}
                    >
                      <option value="">{m.standard}</option>
                      <option value="HMAC_SHA256">HMAC-SHA256</option>
                      <option value="HMAC_SHA1">HMAC-SHA1</option>
                    </select>
                  </div>
                  {signed && (
                    <>
                      {field("keyId")}
                      {field("hmacKey")}
                    </>
                  )}
                </>
              )}
              {provider === vonage && (
                <>
                  {field("apiKey")}
                  {field("token", m.apiSecret)}
                  {field("hmacKey", m.vonageSigning)}
                </>
              )}
              {provider === unifonic ? (
                <>
                  {field("accountId")}
                  {field("senderId")}
                  {field("token", m.appSid)}
                  {field("hmacKey", m.reportSecret)}
                  <span className={setup.status} data-tone="warning">
                    {m.delivery}
                  </span>
                </>
              ) : (
                <div className={styles.wide}>
                  {field("keywords", m.keywords, m.keywordsHint)}
                </div>
              )}
            </div>
          </fieldset>
          {error && (
            <span role="alert" className="field-error">
              {uiErrorMessage(locale, error)}
            </span>
          )}
          {error === "REAUTHENTICATION_REQUIRED" && (
            <a href={privilegedStepUpHref("/app?view=connections")}>
              {t("tenant.support.actions.reauthenticate")}
            </a>
          )}
          <div className={setup.actions}>
            <Button type="submit" loading={busy} variant="primary">
              {pending ? m.recover : m.submit}
            </Button>
          </div>
        </>
      )}
    </form>
  );
}
