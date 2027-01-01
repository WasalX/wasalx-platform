"use client";

import {
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  platformFailureStatus,
  platformRequest,
} from "../../lib/platform-client";
import { formatNumber } from "../../lib/i18n/format.ts";
import { useI18n } from "../I18nProvider";
import { busyButton } from "../design-system/primitives";
import { InlineConfirmation } from "../ModalDialog";
import { NativeDateField } from "../tenant-ui";
import { Dialog, DialogActions } from "./PlatformDialog";
import {
  states,
  statusPath,
  statusWrite,
  textLimits,
  utcInput,
  zones,
  type Kind,
  type RecordDraft,
} from "./status-editor";
import styles from "./PlatformConsole.module.css";
import settings from "./PlatformSettings.module.css";

export function StatusEditor({
  operator,
  kind,
  title,
  draft,
  components,
  close,
  workspace,
}: {
  operator: { csrfToken: string };
  kind: Kind;
  title: string;
  draft: RecordDraft;
  components: RecordDraft[];
  close: (result?: "saved" | "reload") => void;
  workspace: (error?: string) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const label = (key: string) => t(`platformSettings.status.${key}`);
  const f = draft.fields;
  const [now] = useState(() => utcInput(new Date().toISOString()).slice(0, 16));
  const [state, setState] = useState(
    f.state ?? (kind === "incident" ? "INVESTIGATING" : "OPERATIONAL"),
  );
  const [scope, setScope] = useState(f.scope ?? "TENANT");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [pending, setPending] =
    useState<ReturnType<typeof statusWrite>["body"]>();
  const [recipient, setRecipient] = useState(f.recipient);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const limits = textLimits(kind);
  const feedback = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (pending)
      form.current
        ?.querySelector('[role="alertdialog"]')
        ?.scrollIntoView({ block: "nearest" });
    else if (failure) queueMicrotask(() => feedback.current?.focus());
    else
      form.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus();
  }, [errors, pending, failure]);

  function review(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || busy || failure === "conflict") return;
    const result = statusWrite(kind, draft, new FormData(event.currentTarget));
    const target = event.currentTarget.elements.namedItem("tenantId");
    if (target instanceof HTMLSelectElement)
      setRecipient(target.selectedOptions[0]?.text);
    for (const input of event.currentTarget.querySelectorAll("input")) {
      if (input.validity.badInput) result.errors[input.name] = "date";
    }
    setErrors(result.errors);
    setFailure("");
    if (!Object.keys(result.errors).length) setPending(result.body);
  }
  async function publish() {
    if (!pending || busy) return;
    setBusy(true);
    try {
      await platformRequest(operator, statusPath(kind, draft), {
        method: "POST",
        body: pending,
      });
      close("saved");
    } catch (error) {
      setFailure(platformFailureStatus(error) === 409 ? "conflict" : "failed");
      setPending(undefined);
      setBusy(false);
    }
  }
  function error(name: string) {
    const issue = errors[name];
    if (issue === "long")
      return t("common.forms.tooLong", {
        max: formatNumber(limits[name]!, locale),
      });
    if (issue === "control") return t("common.forms.controlCharacters");
    return issue ? label(issue) : undefined;
  }
  function caption(name: string, required: boolean) {
    return (
      <span>
        {label(name)}{" "}
        {required && (
          <span aria-hidden="true">{t("common.forms.required")}</span>
        )}
      </span>
    );
  }
  function field(name: string, options?: ReactNode, required = true) {
    const problem = error(name);
    const attrs = {
      name,
      required,
      "aria-invalid": !!problem,
      "aria-describedby": problem ? `status-${name}` : undefined,
    };
    const value = f[name] ?? "";
    const dir = name.endsWith("Ar") ? "rtl" : "ltr";
    return (
      <div key={name}>
        <label>
          {caption(name, required)}
          {options ? (
            <select
              {...attrs}
              value={
                name === "scope" ? scope : name === "state" ? state : undefined
              }
              defaultValue={
                name === "state" || name === "scope"
                  ? undefined
                  : value || (name === "timeZone" ? "UTC" : "")
              }
              onChange={(event) => {
                if (name === "state") setState(event.target.value);
                if (name === "scope") setScope(event.target.value);
              }}
            >
              {options}
            </select>
          ) : (limits[name] ?? 0) > 160 ? (
            <textarea {...attrs} dir={dir} defaultValue={value} />
          ) : (
            <input
              {...attrs}
              dir={dir}
              readOnly={name === "key" && !!draft.version}
              inputMode={name === "position" ? "numeric" : undefined}
              defaultValue={value || (name === "position" ? "0" : "")}
            />
          )}
        </label>
        {problem && (
          <small className="field-error" id={`status-${name}`}>
            {problem}
          </small>
        )}
      </div>
    );
  }
  function date(name: string, required = true) {
    return (
      <NativeDateField
        name={name}
        type="datetime-local"
        step="any"
        dir="ltr"
        required={required}
        label={caption(
          name === "endsAt" && !required ? "optionalEnd" : name,
          required,
        )}
        defaultValue={f[name] || (required && name !== "endsAt" ? now : "")}
        error={error(name)}
      />
    );
  }
  function audience(tenant: unknown) {
    return tenant ? (
      <>
        {label("TENANT")} <bdi>{recipient}</bdi>
      </>
    ) : (
      label(kind === "notice" ? "GLOBAL" : "public")
    );
  }
  function dismiss() {
    if (failure === "conflict") setBusy(true);
    close(failure === "conflict" ? "reload" : undefined);
  }
  return (
    <Dialog title={title} busy={busy} close={dismiss}>
      {(requestClose) => (
        <form ref={form} noValidate onSubmit={review}>
          <div className={`${styles.formGrid} ${settings.editor}`}>
            {kind === "component" && (
              <>
                {field("key")}
                {field("position")}
              </>
            )}
            {kind === "incident" &&
              field(
                "componentKey",
                <>
                  <option value="">{label("none")}</option>
                  {components.map(({ fields }) => (
                    <option key={fields.key} value={fields.key}>
                      {locale === "ar" ? fields.nameAr : fields.nameEn} (
                      {fields.key})
                    </option>
                  ))}
                </>,
                false,
              )}
            {(kind === "component" || kind === "incident") &&
              field(
                "state",
                states[kind].map((s) => (
                  <option key={s} value={s}>
                    {label(s)}
                  </option>
                )),
              )}
            {kind === "notice" &&
              (draft.version ? (
                <b className={styles.wide}>{audience(f.tenantId)}</b>
              ) : (
                <>
                  {field(
                    "scope",
                    ["TENANT", "GLOBAL"].map((s) => (
                      <option key={s} value={s}>
                        {label(s)}
                      </option>
                    )),
                  )}
                  {scope === "TENANT" && workspace(error("tenantId"))}
                </>
              ))}
            {Object.keys(limits).map((name) => field(name))}
            {kind === "incident" && (
              <>
                {date("startedAt")}
                {state === "RESOLVED" && date("resolvedAt")}
              </>
            )}
            {(kind === "maintenance" || kind === "notice") && (
              <>
                {date("startsAt")}
                {date("endsAt", kind === "maintenance")}
              </>
            )}
            {kind === "maintenance" &&
              field(
                "timeZone",
                zones(f.timeZone).map((zone) => (
                  <option key={zone}>{zone}</option>
                )),
              )}
            {kind === "notice" && (
              <>
                {date("autoClearAt", false)}
                <div className={settings.app}>
                  <label className={settings.check}>
                    <input
                      type="checkbox"
                      name="acknowledgementRequired"
                      defaultChecked={draft.ack}
                    />
                    {label("ack")}
                  </label>
                </div>
              </>
            )}
          </div>
          {failure && (
            <div
              className={styles.dialogFeedback}
              role="alert"
              ref={feedback}
              tabIndex={-1}
            >
              {label(failure)}
              {failure === "conflict" && (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  {...busyButton(busy)}
                  onClick={dismiss}
                >
                  {label("reload")}
                </button>
              )}
            </div>
          )}
          {failure !== "conflict" && (
            <DialogActions
              busy={busy}
              close={requestClose}
              action={label("review")}
            />
          )}
          {pending && (
            <InlineConfirmation
              className={settings.publish}
              aria-labelledby="status-confirm"
              busy={busy}
              cancel={() => setPending(undefined)}
            >
              <b id="status-confirm">{label("confirm")}</b>
              <span>{audience(pending.tenantId)}</span>
              <bdi>
                {String(
                  locale === "ar"
                    ? (pending.titleAr ?? pending.nameAr)
                    : (pending.titleEn ?? pending.nameEn),
                )}
              </bdi>
              {pending.state && <span>{label(String(pending.state))}</span>}
              <div className={settings.actions}>
                <button
                  type="button"
                  className={styles.secondaryButton}
                  data-inline-confirm-initial-focus
                  disabled={busy}
                  onClick={() => setPending(undefined)}
                >
                  {t("platform.dialog.discard.keepEditing")}
                </button>
                <button
                  type="button"
                  className={styles.primaryButton}
                  {...busyButton(busy)}
                  onClick={() => void publish()}
                >
                  {label("publish")}
                </button>
              </div>
            </InlineConfirmation>
          )}
        </form>
      )}
    </Dialog>
  );
}
