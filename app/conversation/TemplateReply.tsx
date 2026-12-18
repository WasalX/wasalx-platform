"use client";

import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { formatNumber } from "../../lib/i18n/format.ts";
import type {
  ApprovedTemplate,
  TemplateReceiptAction,
  TemplateRefusal,
  TicketTemplateList,
} from "../../lib/start-conversation-contract";
import { Button } from "../design-system/primitives";
import { IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import type { TemplateReplyProps } from "./contracts";
import {
  cleanVariable,
  createTemplateSender,
  templateLabel,
  templateParts,
  type TemplateOutcome,
} from "./template-send";
import styles from "./TemplateReply.module.css";

const refusalKeys = {
  NUMBER_UNAVAILABLE: "quickReplies.refused.numberUnavailable",
  CONTACT_UNAVAILABLE: "quickReplies.refused.contactUnavailable",
  CONVERSATION_EXISTS: "quickReplies.refused.conversationExists",
  TEMPLATE_CHANGED: "quickReplies.refused.templateChanged",
  PAYMENT_RESPONSIBILITY_REQUIRED: "quickReplies.refused.payment",
  ACCOUNT_RETIRED: "quickReplies.refused.accountRetired",
  WINDOW_NOT_CLOSED: "quickReplies.refused.windowOpen",
  REFUSED: "quickReplies.refused.refused",
  UNAVAILABLE: "quickReplies.refused.unavailable",
  NOT_ADMITTED: "quickReplies.refused.notAdmitted",
  CANCELLED: "quickReplies.refused.cancelled",
} as const satisfies Record<TemplateRefusal, string>;

const SEARCH_FROM = 7;
const VARIABLE_LIMIT = 1024;

type Catalog =
  | { state: "LOADING" }
  | { state: "FAILED" }
  | { state: "OPEN" }
  | { state: "READY"; templates: ApprovedTemplate[] };

/** Stands in the place of the composer while only approved templates may be sent. */
export function TemplateReply(props: TemplateReplyProps) {
  const { t } = useI18n();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={styles.card}>
      <header>
        {props.canWrite ? (
          <h3 id={titleId}>{t("quickReplies.template.title")}</h3>
        ) : null}
        <p id={props.canWrite ? undefined : titleId}>
          {t("quickReplies.template.reason")}
        </p>
      </header>
      {props.canWrite ? (
        <TemplateFlow
          {...props}
          key={`${props.recoveryScope}:${props.ticketId}`}
        />
      ) : null}
    </section>
  );
}

function TemplateFlow({
  execute,
  onSent,
  recoveryScope,
  ticketId,
}: TemplateReplyProps) {
  const { locale, t } = useI18n();
  const latest = useRef({ execute, onSent });
  useEffect(() => {
    latest.current = { execute, onSent };
  });
  const [sender] = useState(() =>
    createTemplateSender({
      recoveryScope,
      storage: () => window.sessionStorage,
      ticketId,
    }),
  );
  const mounted = useRef(false);
  const [catalog, setCatalog] = useState<Catalog>({ state: "LOADING" });
  const [outcome, setOutcome] = useState<TemplateOutcome | null>(null);
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState<"send" | TemplateReceiptAction | null>(null);
  const [chosen, setChosen] = useState<ApprovedTemplate | null>(null);
  // Kept here, so a send that did not arrive does not lose what was typed.
  const [values, setValues] = useState<string[]>([]);
  const message = useRef<HTMLParagraphElement>(null);

  // The pressed button is gone once a result shows, so the focus moves to the result.
  useEffect(() => {
    if (
      outcome &&
      (!document.activeElement || document.activeElement === document.body)
    )
      message.current?.focus({ preventScroll: true });
  }, [outcome]);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setCatalog({ state: "LOADING" });
      try {
        const result = await latest.current.execute<TicketTemplateList>(
          "TICKET_TEMPLATE_LIST",
          { ticket_id: ticketId },
          signal,
        );
        if (signal?.aborted || !mounted.current) return;
        if (result.window === "OPEN") {
          setCatalog({ state: "OPEN" });
          // The customer wrote again: the parent reloads and shows its composer.
          latest.current.onSent();
        } else if (result.window === "CLOSED")
          setCatalog({ state: "READY", templates: result.templates });
        else setCatalog({ state: "FAILED" });
      } catch {
        if (!signal?.aborted && mounted.current)
          setCatalog({ state: "FAILED" });
      }
    },
    [ticketId],
  );

  useEffect(() => {
    mounted.current = true;
    const abort = new AbortController();
    // Deferred, so the first render matches the server and storage is read in the browser only.
    const timer = window.setTimeout(() => {
      try {
        if (sender.pending() !== null) setOutcome({ state: "UNKNOWN" });
      } catch {
        setOutcome({ state: "STORAGE" });
      }
      void load(abort.signal);
    }, 0);
    return () => {
      mounted.current = false;
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [load, sender]);

  const run = async (
    kind: "send" | TemplateReceiptAction,
    work: () => Promise<TemplateOutcome>,
  ) => {
    if (busy) return;
    setBusy(kind);
    const result = await work();
    if (!mounted.current) return;
    setBusy(null);
    if (result.state === "BUSY") return;
    setOutcome(result);
    setChecked(kind !== "send");
    if (result.state === "SENT") {
      setChosen(null);
      latest.current.onSent();
    } else if (result.state === "NOT_SENT") {
      if (result.reason === "WINDOW_NOT_CLOSED") {
        setChosen(null);
        setCatalog({ state: "OPEN" });
        latest.current.onSent();
      } else if (result.reason === "TEMPLATE_CHANGED") {
        setChosen(null);
        void load();
      }
    }
  };

  if (outcome?.state === "UNKNOWN")
    return (
      <div className={styles.notice} data-tone="warning">
        <p ref={message} role="status" tabIndex={-1}>
          {checked
            ? t("quickReplies.template.stillUnknown")
            : t("quickReplies.template.unknown")}
        </p>
        <div className={styles.actions}>
          {checked ? (
            <Button
              disabled={busy !== null}
              loading={busy === "CANCEL_IF_UNADMITTED"}
              onClick={() =>
                void run("CANCEL_IF_UNADMITTED", () =>
                  sender.check(execute, "CANCEL_IF_UNADMITTED"),
                )
              }
            >
              {t("quickReplies.template.cancel")}
            </Button>
          ) : null}
          <Button
            disabled={busy !== null}
            loading={busy === "LOOKUP"}
            onClick={() => void run("LOOKUP", () => sender.check(execute))}
            variant="primary"
          >
            {t("quickReplies.template.checkAgain")}
          </Button>
        </div>
      </div>
    );

  const text =
    outcome?.state === "SENT"
      ? t("quickReplies.template.sent")
      : outcome?.state === "EXISTING"
        ? t("quickReplies.template.existing", { number: outcome.number })
        : outcome?.state === "STORAGE"
          ? t("quickReplies.template.storage")
          : outcome?.state === "NOT_SENT"
            ? t(refusalKeys[outcome.reason] ?? refusalKeys.REFUSED)
            : null;

  return (
    <>
      {text ? (
        <p
          className={styles.result}
          data-tone={outcome?.state === "SENT" ? "success" : "danger"}
          ref={message}
          role={outcome?.state === "SENT" ? "status" : "alert"}
          tabIndex={-1}
        >
          {text}
        </p>
      ) : null}
      {chosen ? (
        <TemplateForm
          back={() => {
            setChosen(null);
            setOutcome(null);
          }}
          busy={busy !== null}
          onValues={setValues}
          send={(variables) =>
            void run("send", () => sender.send(execute, chosen, variables))
          }
          template={chosen}
          values={values}
        />
      ) : catalog.state === "LOADING" ? (
        <p className={styles.empty} role="status">
          {t("quickReplies.template.loading")}
        </p>
      ) : catalog.state === "READY" ? (
        <TemplateList
          locale={locale}
          onUse={(template) => {
            setOutcome(null);
            setValues(Array.from({ length: template.variables }, () => ""));
            setChosen(template);
          }}
          templates={catalog.templates}
        />
      ) : (
        <div className={styles.notice}>
          <p role="status">
            {catalog.state === "OPEN"
              ? t("quickReplies.template.windowOpen")
              : t("quickReplies.template.unavailable")}
          </p>
          <div className={styles.actions}>
            {catalog.state === "OPEN" ? (
              <Button onClick={() => latest.current.onSent()}>
                {t("quickReplies.template.reload")}
              </Button>
            ) : (
              <Button onClick={() => void load()}>
                {t("common.actions.retry")}
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  );
}

function TemplateList({
  locale,
  onUse,
  templates,
}: {
  locale: "en" | "ar";
  onUse: (template: ApprovedTemplate) => void;
  templates: readonly ApprovedTemplate[];
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const languages = useMemo(
    () => new Intl.DisplayNames([locale], { type: "language" }),
    [locale],
  );
  const languageName = (code: string) => {
    try {
      return languages.of(code.replace(/_/gu, "-")) ?? code;
    } catch {
      return code;
    }
  };
  // The language is worth its space only where one name exists in several languages.
  const repeated = useMemo(() => {
    const seen = new Set<string>();
    const twice = new Set<string>();
    for (const { name } of templates)
      if (seen.has(name)) twice.add(name);
      else seen.add(name);
    return twice;
  }, [templates]);
  const wanted = query.trim().toLowerCase();
  const items = templates.filter((template) =>
    `${templateLabel(template.name)}\n${template.name}\n${template.body}`
      .toLowerCase()
      .includes(wanted),
  );
  if (!templates.length)
    return <p className={styles.empty}>{t("quickReplies.template.none")}</p>;
  return (
    <>
      {templates.length >= SEARCH_FROM ? (
        <input
          aria-label={t("quickReplies.template.search")}
          className={styles.search}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("quickReplies.template.search")}
          type="search"
          value={query}
        />
      ) : null}
      <ul aria-label={t("quickReplies.template.list")} className={styles.list}>
        {items.map((template) => (
          <li key={template.id}>
            <span className={styles.text}>
              <b>
                <bdi>{templateLabel(template.name)}</bdi>
                {repeated.has(template.name) ? (
                  <small> {languageName(template.language)}</small>
                ) : null}
              </b>
              <span className={styles.body} dir="auto">
                <TemplateText body={template.body} values={[]} />
              </span>
            </span>
            <Button
              aria-label={t("quickReplies.template.useNamed", {
                name: templateLabel(template.name),
              })}
              onClick={() => onUse(template)}
            >
              {t("quickReplies.template.use")}
            </Button>
          </li>
        ))}
      </ul>
      <p className={styles.empty} role="status">
        {items.length ? "" : t("quickReplies.template.noMatch")}
      </p>
    </>
  );
}

/** Approved text; a value that is still missing shows as a numbered field. */
function TemplateText({
  body,
  values,
}: {
  body: string;
  values: readonly string[];
}) {
  const { locale, t } = useI18n();
  return (
    <>
      {templateParts(body).map((part, index) => {
        if ("text" in part) return <span key={index}>{part.text}</span>;
        const value = cleanVariable(values[part.variable - 1] ?? "");
        return value ? (
          <bdi key={index}>{value}</bdi>
        ) : (
          <bdi className={styles.blank} key={index}>
            {t("quickReplies.template.value", {
              number: formatNumber(part.variable, locale),
            })}
          </bdi>
        );
      })}
    </>
  );
}

function TemplateForm({
  back,
  busy,
  onValues,
  send,
  template,
  values,
}: {
  back: () => void;
  busy: boolean;
  onValues: (values: string[]) => void;
  send: (variables: string[]) => void;
  template: ApprovedTemplate;
  values: readonly string[];
}) {
  const { locale, t } = useI18n();
  const form = useRef<HTMLFormElement>(null);
  const cleaned = values.map(cleanVariable);
  const complete = cleaned.every(Boolean);
  useEffect(() => {
    form.current
      ?.querySelector<HTMLElement>("input, button[type=submit]")
      ?.focus();
  }, []);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (complete && !busy) send(cleaned);
  };
  return (
    <form className={styles.form} onSubmit={submit} ref={form}>
      <div className={styles.chosen}>
        <IconButton
          className={styles.back}
          disabled={busy}
          icon="chevronstart"
          label={t("quickReplies.template.back")}
          onClick={back}
        />
        <b>
          <bdi>{templateLabel(template.name)}</bdi>
        </b>
      </div>
      <div className={styles.scroll}>
        <div
          aria-label={t("quickReplies.template.preview")}
          className={styles.bubble}
          dir="auto"
          role="group"
        >
          <TemplateText body={template.body} values={values} />
        </div>
        {values.length ? (
          <div className={styles.fields}>
            {values.map((value, index) => (
              <label key={index}>
                {t("quickReplies.template.value", {
                  number: formatNumber(index + 1, locale),
                })}
                <input
                  autoComplete="off"
                  dir="auto"
                  disabled={busy}
                  maxLength={VARIABLE_LIMIT}
                  onChange={(event) =>
                    onValues(
                      values.map((item, position) =>
                        position === index ? event.target.value : item,
                      ),
                    )
                  }
                  required
                  value={value}
                />
              </label>
            ))}
          </div>
        ) : null}
      </div>
      <div className={styles.actions}>
        <Button
          disabled={!complete}
          loading={busy}
          type="submit"
          variant="primary"
        >
          {t("quickReplies.template.send")}
        </Button>
      </div>
    </form>
  );
}
