"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { formatNumber } from "../../lib/i18n/format";
import {
  checkConversationStart,
  customerPhone,
  plainText,
  readPending,
  sendConversationStart,
  startStorageKey,
  templateParts,
  type StoredPending,
} from "../../lib/start-conversation";
import type {
  ApprovedTemplate,
  StartConversationOptions,
  TemplateReceiptAction,
} from "../../lib/start-conversation-contract";
import { useI18n } from "../I18nProvider";
import { InlineConfirmation, ModalDialog } from "../ModalDialog";
import { IconButton, Segmented } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import type { NewConversationProps } from "./contracts";
import { NewCaseForm, useNewCase } from "./NewCase";
import { Field, focusFirstError } from "./NewConversationField";
import { notifyPending, useUnconfirmedStart } from "./new-conversation-pending";
import { templateLabel } from "./template-send";
import styles from "./NewConversation.module.css";

type Way = "whatsapp" | "case";
type Unavailable =
  "noNumber" | "templatesUnavailable" | "noTemplates" | "noTeam";

const PHONE_EXAMPLE = "+966 55 010 0142";
/** Longer lists get a search field. */
const SEARCH_FROM = 12;
const store = () => sessionStorage;
const isolate = (text: string) => `\u2068${text}\u2069`;

function whyUnavailable(options: StartConversationOptions): Unavailable | null {
  if (!options.connections.length) return "noNumber";
  if (options.templates_state !== "READY") return "templatesUnavailable";
  if (!options.templates.length) return "noTemplates";
  return options.teams.length ? null : "noTeam";
}

function useMounted() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** A result or a question that takes the place of the form. */
function Panel({ actions, text }: { actions: ReactNode; text: string }) {
  const message = useRef<HTMLParagraphElement>(null);
  useEffect(() => message.current?.focus({ preventScroll: true }), []);
  return (
    <div className={styles.panel}>
      <p ref={message} tabIndex={-1}>
        {text}
      </p>
      <div className={styles.actions}>{actions}</div>
    </div>
  );
}

function Recovery({
  busy,
  canWrite,
  check,
  notice,
  stop,
  text,
}: {
  busy: boolean;
  canWrite: boolean;
  check: (action: TemplateReceiptAction) => void;
  notice: string | null;
  stop: string;
  text: string;
}) {
  const { t } = useI18n();
  return (
    <>
      <Panel
        actions={
          <>
            <Button
              loading={busy}
              onClick={() => check("LOOKUP")}
              variant="primary"
            >
              {t("newConversation.checkAgain")}
            </Button>
            <Button
              disabled={busy || !canWrite}
              onClick={() => check("CANCEL_IF_UNADMITTED")}
            >
              {stop}
            </Button>
          </>
        }
        text={text}
      />
      <p className={styles.help} role="status">
        {notice}
      </p>
    </>
  );
}

function WhatsAppForm({
  canWrite,
  execute,
  onBusy,
  onDirty,
  onOpened,
  onUnavailable,
  recoveryScope,
}: {
  canWrite: boolean;
  execute: WorkspaceExecutor;
  onBusy: (busy: boolean) => void;
  onDirty: (dirty: boolean) => void;
  onOpened: (ticketNumber: string) => void;
  /** The first answer has nothing to send, so the case form opens instead. */
  onUnavailable: (reason: Unavailable) => void;
  recoveryScope: string;
}) {
  const { locale, t } = useI18n();
  const key = startStorageKey(recoveryScope);
  const mounted = useMounted();
  const working = useRef(false);
  // Only the first answer may leave for the case form, and never past a recovered result.
  const loaded = useRef(readPending(store, key) !== null);
  const phoneField = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<StoredPending>(() =>
    readPending(store, key),
  );
  const [existing, setExisting] = useState<string | null>(null);
  const [options, setOptions] = useState<StartConversationOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connection, setConnection] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searchable, setSearchable] = useState(false);
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<ApprovedTemplate | null>(null);
  const [values, setValues] = useState<string[]>([]);
  const [team, setTeam] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const waiting = pending !== null;

  useEffect(() => {
    // An unconfirmed message comes first; its form loads once it is settled.
    if (waiting) return;
    const controller = new AbortController();
    const timer = setTimeout(
      () => {
        setLoading(true);
        void execute<StartConversationOptions>(
          "CONVERSATION_START_OPTIONS",
          {
            ...(connection ? { connection_id: connection } : {}),
            ...(query ? { query } : {}),
          },
          controller.signal,
        )
          .then((value) => {
            if (controller.signal.aborted) return;
            const first = !loaded.current;
            loaded.current = true;
            const reason = whyUnavailable(value);
            const otherNumber = value.connections.some(
              (item) => item.templates && item.id !== value.connection_id,
            );
            if (first && reason && (reason === "noTeam" || !otherNumber)) {
              onUnavailable(reason);
              return;
            }
            setFailed(false);
            setOptions(value);
            if (!query) setSearchable(value.templates.length > SEARCH_FROM);
            setTeam((old) =>
              value.teams.some((item) => item.id === old)
                ? old
                : value.teams.length === 1
                  ? value.teams[0]!.id
                  : "",
            );
            // The list may have lost or changed the chosen text; a search only hides it.
            if (!query)
              setTemplate((old) =>
                old && value.templates.some((item) => item.id === old.id)
                  ? old
                  : null,
              );
          })
          .catch(() => {
            if (controller.signal.aborted) return;
            if (!loaded.current) onUnavailable("templatesUnavailable");
            else setFailed(true);
          })
          .finally(() => {
            if (!controller.signal.aborted) setLoading(false);
          });
      },
      query ? 300 : 0,
    );
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [waiting, connection, query, attempt, execute, onUnavailable]);

  const ready = options !== null;
  useEffect(() => {
    if (ready) phoneField.current?.focus();
  }, [ready]);
  useEffect(() => onBusy(busy), [busy, onBusy]);
  const dirty = Boolean(phone || name || template);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const from = connection ?? options?.connection_id ?? null;
  const number = options?.connections.find((item) => item.id === from);
  const to = customerPhone(phone);
  const filled = Array.from({ length: template?.variables ?? 0 }, (_, index) =>
    plainText(values[index] ?? ""),
  );
  const phoneError = !to
    ? t("newConversation.error.phone", {
        example: isolate(PHONE_EXAMPLE.replaceAll(" ", "\u00a0")),
      })
    : number?.phone && customerPhone(number.phone) === to
      ? t("newConversation.error.ownNumber")
      : undefined;
  const templateError = template
    ? undefined
    : t("newConversation.error.template");
  const teamError = team ? undefined : t("newConversation.error.team");
  const valueErrors = filled.map((value) =>
    value ? undefined : t("newConversation.error.value"),
  );

  const finish = (
    result: Awaited<ReturnType<typeof sendConversationStart>>,
    checked: boolean,
  ) => {
    setPending(readPending(store, key));
    notifyPending();
    switch (result.state) {
      case "APPLIED":
        onOpened(result.ticket_number);
        return;
      case "EXISTING":
        setExisting(result.ticket_number);
        return;
      case "NOT_APPLIED":
        setError(t(`newConversation.refused.${result.reason}`));
        // The list on screen is no longer the approved one.
        if (result.reason === "TEMPLATE_CHANGED") {
          setTemplate(null);
          setAttempt((value) => value + 1);
        }
        return;
      case "INVALID":
        setError(t("newConversation.invalid"));
        return;
      case "NO_STORAGE":
        setError(t("newConversation.storage"));
        return;
      case "UNKNOWN":
        if (checked) setNotice(t("newConversation.stillUnknown"));
    }
  };

  const run = async (
    work: () => ReturnType<typeof sendConversationStart>,
    checked: boolean,
  ) => {
    working.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await work();
      if (mounted.current) finish(result, checked);
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (working.current || !canWrite || loading) return;
    if (
      phoneError ||
      templateError ||
      teamError ||
      valueErrors.some(Boolean) ||
      !from
    ) {
      setSubmitted(true);
      focusFirstError(event.currentTarget);
      return;
    }
    setSubmitted(false);
    const customerName = plainText(name);
    const input = {
      operation_id: crypto.randomUUID(),
      connection_id: from,
      to: to!,
      ...(customerName ? { customer_name: customerName } : {}),
      template_id: template!.id,
      variables: filled,
      team_id: team,
    };
    void run(
      () =>
        sendConversationStart({
          execute,
          input,
          key,
          store,
          current: () => mounted.current,
        }),
      false,
    );
  };

  const check = (action: TemplateReceiptAction) => {
    if (working.current || !pending || pending === "UNREADABLE") return;
    if (action !== "LOOKUP" && !canWrite) return;
    void run(
      () =>
        checkConversationStart({
          action,
          execute,
          key,
          pending,
          store,
          current: () => mounted.current,
        }),
      true,
    );
  };

  if (existing)
    return (
      <Panel
        actions={
          <Button onClick={() => onOpened(existing)} variant="primary">
            {t("newConversation.openExisting")}
          </Button>
        }
        text={t("newConversation.existing")}
      />
    );
  if (pending === "UNREADABLE")
    return <Panel actions={null} text={t("newConversation.unreadable")} />;
  if (pending)
    return (
      <Recovery
        busy={busy}
        canWrite={canWrite}
        check={check}
        notice={notice}
        stop={t("newConversation.stop")}
        text={t("newConversation.unknown")}
      />
    );
  const alert = error ? (
    <p className={styles.alert} role="alert">
      {error}
    </p>
  ) : null;
  const retry = (
    <Button onClick={() => setAttempt((value) => value + 1)}>
      {t("newConversation.tryAgain")}
    </Button>
  );
  if (!options)
    return (
      <>
        {alert}
        {failed && !loading ? (
          <div className={styles.panel}>
            <p>{t("newConversation.templatesUnavailable")}</p>
            {retry}
          </div>
        ) : (
          <p role="status">{t("newConversation.loading")}</p>
        )}
      </>
    );

  // An empty search result is not a number without messages.
  const unavailable = failed
    ? "templatesUnavailable"
    : query && options.templates_state === "READY"
      ? null
      : whyUnavailable(options);
  const listed =
    template && !options.templates.some((item) => item.id === template.id)
      ? [template, ...options.templates]
      : options.templates;
  // Two languages of one template share its name.
  const repeated = (item: ApprovedTemplate) =>
    listed.some((other) => other.id !== item.id && other.name === item.name);

  return (
    <form className={styles.form} noValidate onSubmit={submit}>
      {options.connections.length > 1 ? (
        <Field id="new-conversation-from" label={t("newConversation.from")}>
          {(field) => (
            <select
              {...field}
              disabled={busy}
              onChange={(event) => {
                setConnection(event.target.value);
                setQuery("");
                setTemplate(null);
                setValues([]);
                setLoading(true);
              }}
              value={from ?? ""}
            >
              {options.connections.map((item) => (
                <option
                  disabled={!item.templates}
                  key={item.id}
                  value={item.id}
                >
                  {item.templates
                    ? `${item.name}${item.phone ? ` · ${isolate(item.phone)}` : ""}`
                    : t("newConversation.notReady", {
                        name: isolate(item.name),
                      })}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      <div className={styles.pair}>
        <Field
          error={submitted ? phoneError : undefined}
          id="new-conversation-to"
          label={t("newConversation.to")}
        >
          {(field) => (
            <input
              {...field}
              autoComplete="off"
              dir="ltr"
              disabled={busy}
              inputMode="tel"
              maxLength={40}
              onChange={(event) => setPhone(event.target.value)}
              placeholder={PHONE_EXAMPLE}
              ref={phoneField}
              required
              type="tel"
              value={phone}
            />
          )}
        </Field>
        <Field
          id="new-conversation-name"
          label={t("newConversation.name")}
          optional
        >
          {(field) => (
            <input
              {...field}
              autoComplete="off"
              dir="auto"
              disabled={busy}
              maxLength={100}
              onChange={(event) => setName(event.target.value)}
              value={name}
            />
          )}
        </Field>
      </div>
      {unavailable && !loading ? (
        <div className={styles.panel} role="status">
          <p>{t(`newConversation.${unavailable}`)}</p>
          {unavailable === "templatesUnavailable" ? retry : null}
        </div>
      ) : (
        <>
          {searchable ? (
            <Field
              id="new-conversation-search"
              label={t("newConversation.findTemplate")}
            >
              {(field) => (
                <input
                  {...field}
                  dir="auto"
                  disabled={busy}
                  maxLength={160}
                  onChange={(event) => setQuery(plainText(event.target.value))}
                  type="search"
                />
              )}
            </Field>
          ) : null}
          <Field
            error={submitted ? templateError : undefined}
            id="new-conversation-template"
            label={t("newConversation.template")}
          >
            {(field) => (
              <select
                {...field}
                disabled={busy || (loading && !searchable)}
                onChange={(event) => {
                  setTemplate(
                    listed.find((item) => item.id === event.target.value) ??
                      null,
                  );
                  setValues([]);
                }}
                required
                value={template?.id ?? ""}
              >
                <option value="">{t("newConversation.chooseTemplate")}</option>
                {listed.map((item) => (
                  <option key={item.id} value={item.id}>
                    {repeated(item)
                      ? `${isolate(templateLabel(item.name))} (${item.language})`
                      : templateLabel(item.name)}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {query && !loading && !options.templates.length ? (
            <p className={styles.help} role="status">
              {t("newConversation.noMatch")}
            </p>
          ) : null}
          {template ? (
            <>
              <div className={styles.pair}>
                {filled.map((_, index) => (
                  <Field
                    error={submitted ? valueErrors[index] : undefined}
                    id={`new-conversation-value-${index + 1}`}
                    key={index}
                    label={t("newConversation.value", {
                      number: formatNumber(index + 1, locale),
                    })}
                  >
                    {(field) => (
                      <input
                        {...field}
                        autoComplete="off"
                        dir="auto"
                        disabled={busy}
                        maxLength={1024}
                        onChange={(event) => {
                          const value = event.target.value;
                          setValues((old) => {
                            const next = [...old];
                            next[index] = value;
                            return next;
                          });
                        }}
                        required
                        value={values[index] ?? ""}
                      />
                    )}
                  </Field>
                ))}
              </div>
              <div
                aria-label={t("newConversation.preview")}
                className={styles.wall}
                role="group"
              >
                <p className={styles.bubble} dir="auto">
                  {templateParts(template.body).map((part, index) =>
                    "text" in part ? (
                      part.text
                    ) : filled[part.variable] ? (
                      <bdi key={index}>{filled[part.variable]}</bdi>
                    ) : (
                      <bdi className={styles.blank} key={index}>
                        {t("newConversation.value", {
                          number: formatNumber(part.variable + 1, locale),
                        })}
                      </bdi>
                    ),
                  )}
                </p>
              </div>
            </>
          ) : null}
        </>
      )}
      {options.teams.length > 1 ? (
        <Field
          error={submitted ? teamError : undefined}
          id="new-conversation-team"
          label={t("newConversation.team")}
        >
          {(field) => (
            <select
              {...field}
              disabled={busy}
              onChange={(event) => setTeam(event.target.value)}
              required
              value={team}
            >
              <option value="">{t("newConversation.chooseTeam")}</option>
              {options.teams.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {alert}
      <Button
        className={styles.submit}
        disabled={Boolean(unavailable) || (loading && !query)}
        loading={busy}
        type="submit"
        variant="primary"
      >
        {t("newConversation.send")}
      </Button>
    </form>
  );
}

function Dialog({
  canWrite,
  execute,
  mutationHeaders,
  onClose,
  onOpened,
  recoveryScope,
}: NewConversationProps) {
  const { t } = useI18n();
  const opened = useCallback(
    (ticketNumber: string) => {
      onClose();
      onOpened(ticketNumber);
    },
    [onOpened, onClose],
  );
  const [denied, setDenied] = useState(false);
  const creation = useNewCase({
    canWrite,
    execute,
    mutationHeaders,
    onCreated: opened,
    onDenied: () => setDenied(true),
    recoveryScope,
  });
  const [way, setWay] = useState<Way>(() =>
    creation.pending !== null ? "case" : "whatsapp",
  );
  const [caseSeen, setCaseSeen] = useState(way === "case");
  const [unavailable, setUnavailable] = useState<Unavailable | null>(null);
  const [startBusy, setStartBusy] = useState(false);
  const [startDirty, setStartDirty] = useState(false);
  const [caseDirty, setCaseDirty] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const showUnavailable = useCallback((reason: Unavailable) => {
    setUnavailable(reason);
    setStartDirty(false);
    setCaseSeen(true);
    setWay("case");
  }, []);

  const busy = startBusy || creation.busy;
  const dirty = !denied && (startDirty || caseDirty);
  const unconfirmed = useUnconfirmedStart(recoveryScope);
  const requestClose = () => {
    if (busy || creation.uploading) return;
    if (dirty) setConfirming(true);
    else onClose();
  };

  return (
    <ModalDialog
      aria-labelledby="new-conversation-title"
      className={styles.dialog}
      close={requestClose}
      data-unsaved={dirty || unconfirmed || undefined}
    >
      <div className={styles.head}>
        <h2 id="new-conversation-title">{t("newConversation.title")}</h2>
        <IconButton
          className={styles.close}
          disabled={busy}
          icon="close"
          label={t("newConversation.close")}
          onClick={requestClose}
        />
      </div>
      {denied ? (
        <p className={styles.alert} role="alert">
          {t("inbox.accessDenied")}
        </p>
      ) : !canWrite && !unconfirmed ? (
        <p>{t("newConversation.readOnly")}</p>
      ) : (
        <>
          {unavailable ? (
            <p className={styles.help} role="status">
              {t(`newConversation.${unavailable}`)}{" "}
              {unavailable === "templatesUnavailable" ? (
                <button
                  className={styles.link}
                  onClick={() => {
                    setUnavailable(null);
                    setWay("whatsapp");
                  }}
                  type="button"
                >
                  {t("newConversation.tryAgain")}
                </button>
              ) : null}
            </p>
          ) : (
            <Segmented
              className={styles.ways}
              label={t("newConversation.way")}
              onChange={(next: Way) => {
                if (busy || creation.uploading) return;
                setWay(next);
                if (next === "case") setCaseSeen(true);
              }}
              options={[
                { label: t("newConversation.whatsapp"), value: "whatsapp" },
                { label: t("newConversation.case"), value: "case" },
              ]}
              value={way}
            />
          )}
          {unavailable ? null : (
            <div className={styles.way} hidden={way !== "whatsapp"}>
              <WhatsAppForm
                canWrite={canWrite}
                execute={execute}
                onBusy={setStartBusy}
                onDirty={setStartDirty}
                onOpened={opened}
                onUnavailable={showUnavailable}
                recoveryScope={recoveryScope}
              />
            </div>
          )}
          {caseSeen ? (
            <div className={styles.way} hidden={way !== "case"}>
              {creation.pending === "UNREADABLE" ? (
                <Panel actions={null} text={t("newConversation.unreadable")} />
              ) : creation.pending ? (
                <Recovery
                  busy={creation.busy}
                  canWrite={canWrite}
                  check={(action) => void creation.check(action)}
                  notice={creation.notice}
                  stop={t("newConversation.stopCase")}
                  text={t("newConversation.unknownCase")}
                />
              ) : creation.notice ? (
                <p className={styles.help} role="status">
                  {creation.notice}
                </p>
              ) : null}
              <div className={styles.way} hidden={creation.pending !== null}>
                <NewCaseForm
                  canWrite={canWrite}
                  creation={creation}
                  onDirty={setCaseDirty}
                />
              </div>
            </div>
          ) : null}
        </>
      )}
      {confirming ? (
        <InlineConfirmation
          aria-label={t("ticketExtras.closeDraft")}
          cancel={() => setConfirming(false)}
          className={styles.confirm}
        >
          <p>
            {t(
              unconfirmed
                ? "ticketExtras.closeUnknownHelp"
                : "ticketExtras.closeDraftHelp",
            )}
          </p>
          <div className={styles.actions}>
            <Button
              data-inline-confirm-initial-focus
              onClick={() => setConfirming(false)}
            >
              {t("ticketExtras.keepDraft")}
            </Button>
            <Button onClick={onClose} variant="danger">
              {t("ticketExtras.closeDraft")}
            </Button>
          </div>
        </InlineConfirmation>
      ) : null}
    </ModalDialog>
  );
}

/** Starts a conversation with an approved WhatsApp message, or opens a case. */
export function NewConversation(props: NewConversationProps) {
  // Drafts and references never cross from one person or workspace to another.
  return <Dialog {...props} key={props.recoveryScope} />;
}

/** Stands in the Inbox while the dialog is closed and a result is still unknown. */
export function UnconfirmedConversationNotice({
  onReview,
  recoveryScope,
}: {
  onReview: () => void;
  recoveryScope: string;
}) {
  const { t } = useI18n();
  const unconfirmed = useUnconfirmedStart(recoveryScope);
  if (!unconfirmed) return null;
  return (
    <div className={styles.notice} data-unsaved role="status">
      <p>{t("newConversation.pending")}</p>
      <Button onClick={onReview}>{t("newConversation.review")}</Button>
    </div>
  );
}
