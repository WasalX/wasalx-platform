"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import {
  NATIVE_BODY_LIMIT,
  type InboxCreateInput,
  type InboxCreateOptions,
  type InboxUpload,
} from "../../lib/inbox-contract";
import {
  createStorageKey,
  readPending,
  type PendingOperation,
  type StoredPending,
} from "../../lib/start-conversation";
import type { TemplateReceiptAction } from "../../lib/start-conversation-contract";
import { useI18n } from "../I18nProvider";
import { Button } from "../design-system/primitives";
import type { WorkspaceExecutor } from "../settings/workspace-executor";
import { TicketAttachmentPicker } from "../TicketInbox";
import { Field, focusFirstError } from "./NewConversationField";
import { notifyPending } from "./new-conversation-pending";
import styles from "./NewConversation.module.css";

type Staged = { cache: string; group: string; files: InboxUpload[] };
type CreateReceipt = {
  state: string;
  terminal?: boolean;
  operation_id?: string;
  ticket_number?: string;
  article_id?: string;
};
export type CaseCreation = ReturnType<typeof useNewCase>;

const store = () => sessionStorage;
const refused = (error: unknown) =>
  [401, 403].includes((error as { status?: number } | null)?.status ?? 0);

/** Creates one case, keeps the reference of an unconfirmed attempt, and stages its files. */
export function useNewCase({
  canWrite,
  execute,
  mutationHeaders,
  onCreated,
  onDenied,
  recoveryScope,
}: {
  canWrite: boolean;
  execute: WorkspaceExecutor;
  mutationHeaders?: Record<string, string>;
  onCreated: (ticketNumber: string) => void;
  /** Access ended: the caller drops everything private. */
  onDenied: () => void;
  recoveryScope: string;
}) {
  const { t } = useI18n();
  const key = createStorageKey(recoveryScope);
  const [pending, setPending] = useState<StoredPending>(() =>
    readPending(store, key),
  );
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [staged, setStaged] = useState<Staged | null>(null);
  const stagedRef = useRef<Staged | null>(null);
  const working = useRef(false);
  const mounted = useRef(true);
  const denied = useRef(false);
  const deny = useRef(onDenied);
  useLayoutEffect(() => {
    deny.current = onDenied;
  }, [onDenied]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const live = () => mounted.current && !denied.current;
  const stage = (next: Staged | null) => {
    stagedRef.current = next;
    setStaged(next);
  };
  const refuse = useCallback(() => {
    if (!mounted.current || denied.current) return;
    denied.current = true;
    stagedRef.current = null;
    setStaged(null);
    deny.current();
  }, []);
  const settle = () => {
    sessionStorage.removeItem(key);
    setPending(null);
    notifyPending();
  };

  const loadOptions = useCallback(
    async (input: Record<string, unknown>, signal: AbortSignal) => {
      try {
        return await execute<InboxCreateOptions>(
          "CREATE_OPTIONS",
          input,
          signal,
        );
      } catch (failure) {
        if (!signal.aborted && refused(failure)) refuse();
        throw failure;
      }
    },
    [execute, refuse],
  );

  const create = async (input: InboxCreateInput) => {
    if (working.current || pending !== null || !canWrite || !live()) return;
    working.current = true;
    setError(null);
    setNotice(null);
    // The stored reference is read again: another copy of this dialog may have started.
    const stored = readPending(store, key);
    if (stored !== null) {
      setPending(stored);
      working.current = false;
      return;
    }
    const receipt: PendingOperation = { operation_id: input.operation_id };
    try {
      sessionStorage.setItem(key, JSON.stringify(receipt));
    } catch {
      setError(t("ticketExtras.storageUnavailable"));
      working.current = false;
      return;
    }
    setBusy(true);
    try {
      const result = await execute<CreateReceipt>("CREATE_TICKET", input);
      if (
        live() &&
        result.state === "APPLIED" &&
        result.operation_id === input.operation_id &&
        result.ticket_number &&
        result.article_id
      ) {
        settle();
        stage(null);
        onCreated(result.ticket_number);
      }
    } catch (failure) {
      // The outcome is unknown; the kept reference decides it.
      if (refused(failure)) refuse();
    } finally {
      working.current = false;
      if (mounted.current) {
        setPending(readPending(store, key));
        setBusy(false);
      }
      notifyPending();
    }
  };

  const check = async (action: TemplateReceiptAction) => {
    if (!pending || pending === "UNREADABLE" || working.current || !live())
      return;
    if (action !== "LOOKUP" && !canWrite) return;
    working.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const result = await execute<CreateReceipt>("CREATE_RECEIPT", {
        ...pending,
        action,
      });
      if (!live()) return;
      if (result.state === "APPLIED") {
        settle();
        stage(null);
        if (result.ticket_number) onCreated(result.ticket_number);
      } else if (result.state === "NOT_APPLIED" && result.terminal === true) {
        settle();
        setNotice(t("newConversation.caseNotCreated"));
      } else setNotice(t("newConversation.stillUnknown"));
    } catch (failure) {
      if (refused(failure)) refuse();
      else if (live()) setNotice(t("newConversation.stillUnknown"));
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const blocked = () =>
    working.current || pending !== null || !canWrite || !live();
  const upload = async (group: string, files: File[]) => {
    if (blocked()) return;
    working.current = true;
    setUploading(true);
    setError(null);
    const existing = stagedRef.current ?? {
      cache: crypto.randomUUID(),
      group,
      files: [],
    };
    const headers = { ...mutationHeaders };
    delete headers["content-type"];
    delete headers["Content-Type"];
    try {
      for (const file of files) {
        if (!live()) return;
        const body = new FormData();
        body.set("operation", "TICKET_UPLOAD");
        body.set(
          "input",
          JSON.stringify({
            create_group_id: group,
            upload_cache_id: existing.cache,
          }),
        );
        body.set("file", file, file.name);
        const response = await fetch("/api/inbox/upload", {
          method: "POST",
          headers,
          body,
        });
        if ([401, 403].includes(response.status)) refuse();
        if (!response.ok) throw new Error("Upload failed");
        const result = (await response.json()) as {
          items: {
            id: string;
            filename: string;
            mime_type: string;
            size: number;
          }[];
        };
        if (!live()) return;
        stage({
          ...existing,
          files: [
            ...(stagedRef.current?.files ?? []),
            ...result.items.map((item) => ({
              id: item.id,
              name: item.filename,
              bytes: item.size,
              mime_type: item.mime_type,
            })),
          ],
        });
      }
    } finally {
      working.current = false;
      if (mounted.current) setUploading(false);
    }
  };
  const removeUpload = async (file: InboxUpload) => {
    const value = stagedRef.current;
    if (!value || blocked()) return;
    working.current = true;
    setUploading(true);
    try {
      await execute("REMOVE_UPLOAD", {
        create_group_id: value.group,
        upload_cache_id: value.cache,
        upload_store_id: file.id,
      });
      const current = stagedRef.current;
      if (!live() || current?.cache !== value.cache) return;
      const files = current.files.filter((item) => item.id !== file.id);
      stage({ ...current, files });
    } catch (failure) {
      if (refused(failure)) refuse();
      throw failure;
    } finally {
      working.current = false;
      if (mounted.current) setUploading(false);
    }
  };
  /** An emptied upload set belongs to its old team, so a new team starts a new one. */
  const teamChanged = () => {
    if (!stagedRef.current?.files.length) stage(null);
  };

  return {
    busy,
    check,
    create,
    error,
    files: staged?.files ?? [],
    formId: staged?.cache ?? null,
    loadOptions,
    notice,
    pending,
    removeUpload,
    teamChanged,
    upload,
    uploading,
  };
}

type Errors = Partial<
  Record<
    "team" | "customer" | "email" | "subject" | "mode" | "state" | "message",
    string
  >
>;

/** The form for a case by email, or for a call or visit written down as a note. */
export function NewCaseForm({
  canWrite,
  creation,
  onDirty,
}: {
  canWrite: boolean;
  creation: CaseCreation;
  onDirty: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const { loadOptions } = creation;
  const [options, setOptions] = useState<InboxCreateOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [group, setGroup] = useState("");
  const [customer, setCustomer] = useState("");
  const [query, setQuery] = useState("");
  const [customerMode, setCustomerMode] = useState<"existing" | "new">(
    "existing",
  );
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [owner, setOwner] = useState("");
  const [state, setState] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [internal, setInternal] = useState(true);
  const [more, setMore] = useState(false);
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      setLoading(true);
      setLoadFailed(false);
      void loadOptions(
        {
          ...(group ? { group_id: group } : {}),
          ...(query.trim().length >= 2 ? { query: query.trim() } : {}),
        },
        controller.signal,
      )
        .then((value) => {
          if (controller.signal.aborted) return;
          setOptions(value);
          setOwner((old) =>
            value.owners.some((item) => item.id === old) ? old : "",
          );
          setState((old) =>
            value.states.some((item) => item.id === old)
              ? old
              : (value.states.find((item) => !item.closed)?.id ?? ""),
          );
          if (!value.channels.email) setInternal(true);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setOptions(null);
          setLoadFailed(true);
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    }, 250);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [group, query, loadOptions, attempt]);

  const { files } = creation;
  const dirty = Boolean(
    title || body || customer || email || name || files.length,
  );
  useEffect(() => onDirty(dirty), [dirty, onDirty]);

  const selected = options?.customers.find((item) => item.id === customer);
  const recipient = customerMode === "new" ? email.trim() : selected?.email;
  const locked = creation.busy || creation.uploading || !canWrite;
  const disabled = locked || loading;

  const errors: Errors = {};
  if (!group) errors.team = t("newConversation.error.team");
  if (customerMode === "existing" && !selected)
    errors.customer = t("newConversation.error.customer");
  if (customerMode === "new" && !/^[^\s@]+@[^\s@]+$/u.test(email.trim()))
    errors.email = t("newConversation.error.email");
  if (!title.trim()) errors.subject = t("newConversation.error.subject");
  if (!internal && (!options?.channels.email || (selected && !recipient)))
    errors.mode = t("newConversation.error.recipient");
  if (!state) errors.state = t("newConversation.error.state");
  if (!body.trim() && !files.length)
    errors.message = t("newConversation.error.message");
  const shown = submitted ? errors : {};

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (disabled || !options?.can_create) return;
    if (Object.keys(errors).length) {
      setSubmitted(true);
      if (errors.state) setMore(true);
      focusFirstError(event.currentTarget);
      return;
    }
    setSubmitted(false);
    // The workspace chooses sender and routing; only the acknowledged files are named.
    void creation.create({
      operation_id: crypto.randomUUID(),
      title,
      group_id: group,
      ...(customerMode === "existing"
        ? { customer_id: selected!.id }
        : {
            customer: {
              email: email.trim(),
              ...(name.trim() ? { name: name.trim() } : {}),
            },
          }),
      state_id: state,
      body,
      internal,
      ...(owner ? { owner_id: owner } : {}),
      ...(creation.formId
        ? {
            form_id: creation.formId,
            attachment_ids: files.map((file) => file.id),
          }
        : {}),
    });
  };

  if (loadFailed && !options)
    return (
      <div className={styles.panel} role="alert">
        <p>{t("ticketExtras.optionsFailed")}</p>
        <Button onClick={() => setAttempt((value) => value + 1)}>
          {t("newConversation.tryAgain")}
        </Button>
      </div>
    );
  if (!options) return <p role="status">{t("newConversation.loading")}</p>;
  if (!options.can_create) return <p>{t("ticketExtras.createUnavailable")}</p>;

  return (
    <form className={styles.form} noValidate onSubmit={submit}>
      <div className={styles.pair}>
        <Field
          error={shown.team}
          id="wx-ticket-create-team"
          label={t("ticketExtras.team")}
        >
          {(field) => (
            <select
              {...field}
              disabled={locked || files.length > 0}
              onChange={(event) => {
                setLoading(true);
                setGroup(event.target.value);
                setCustomer("");
                creation.teamChanged();
              }}
              required
              value={group}
            >
              <option value="">{t("ticketExtras.chooseTeam")}</option>
              {options.groups.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field id="wx-ticket-customer-mode" label={t("ticketExtras.customer")}>
          {(field) => (
            <select
              {...field}
              disabled={disabled}
              onChange={(event) =>
                setCustomerMode(event.target.value as "existing" | "new")
              }
              value={customerMode}
            >
              <option value="existing">
                {t("ticketExtras.existingCustomer")}
              </option>
              <option value="new">{t("ticketExtras.firstContact")}</option>
            </select>
          )}
        </Field>
      </div>
      {files.length ? (
        <p className={styles.help}>
          {t("ticketExtras.removeBeforeTeamChange")}
        </p>
      ) : null}
      {customerMode === "existing" ? (
        <>
          <Field
            id="wx-ticket-customer-query"
            label={t("ticketExtras.findCustomer")}
          >
            {(field) => (
              <input
                {...field}
                disabled={locked}
                maxLength={160}
                onChange={(event) => {
                  setLoading(true);
                  setQuery(event.target.value);
                  setCustomer("");
                }}
                type="search"
                value={query}
              />
            )}
          </Field>
          <Field
            error={shown.customer}
            id="wx-ticket-customer"
            label={t("ticketExtras.chooseCustomer")}
          >
            {(field) => (
              <select
                {...field}
                disabled={disabled}
                onChange={(event) => setCustomer(event.target.value)}
                required
                value={customer}
              >
                <option value="" />
                {options.customers.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                    {item.email ? ` · ${item.email}` : ""}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </>
      ) : (
        <div className={styles.pair}>
          <Field
            error={shown.email}
            id="wx-ticket-new-email"
            label={t("ticketExtras.customerEmail")}
          >
            {(field) => (
              <input
                {...field}
                autoComplete="off"
                dir="ltr"
                disabled={locked}
                maxLength={320}
                onChange={(event) => setEmail(event.target.value)}
                required
                type="email"
                value={email}
              />
            )}
          </Field>
          <Field
            id="wx-ticket-new-name"
            label={t("newConversation.name")}
            optional
          >
            {(field) => (
              <input
                {...field}
                autoComplete="off"
                dir="auto"
                disabled={locked}
                maxLength={100}
                onChange={(event) => setName(event.target.value)}
                value={name}
              />
            )}
          </Field>
        </div>
      )}
      <Field
        error={shown.subject}
        id="wx-ticket-title"
        label={t("ticketExtras.subject")}
      >
        {(field) => (
          <input
            {...field}
            dir="auto"
            disabled={locked}
            maxLength={200}
            onChange={(event) => setTitle(event.target.value)}
            required
            value={title}
          />
        )}
      </Field>
      <Field
        error={shown.mode}
        id="wx-ticket-mode"
        label={t("ticketExtras.messageKind")}
      >
        {(field) => (
          <select
            {...field}
            disabled={disabled}
            onChange={(event) => setInternal(event.target.value === "note")}
            value={internal ? "note" : "email"}
          >
            <option disabled={!options.channels.note} value="note">
              {t("ticketExtras.internalNote")}
            </option>
            <option
              disabled={!options.channels.email || !recipient}
              value="email"
            >
              {t("ticketExtras.emailCustomer")}
            </option>
          </select>
        )}
      </Field>
      {!internal && recipient ? (
        <p className={styles.help}>
          {t("ticketExtras.emailRecipient", {
            email: `\u2068${recipient}\u2069`,
          })}
        </p>
      ) : null}
      <Field
        error={shown.message}
        id="wx-ticket-create-body"
        label={t("ticketExtras.message")}
      >
        {(field) => (
          <textarea
            {...field}
            dir="auto"
            disabled={locked}
            maxLength={NATIVE_BODY_LIMIT}
            onChange={(event) => setBody(event.target.value)}
            required={!files.length}
            rows={5}
            value={body}
          />
        )}
      </Field>
      <TicketAttachmentPicker
        disabled={disabled || !group}
        files={files}
        id="inbox-create-files"
        key={group}
        limits={options.upload_constraints}
        remove={creation.removeUpload}
        upload={(selection) => creation.upload(group, selection)}
      />
      <details
        className={styles.more}
        onToggle={(event) => setMore(event.currentTarget.open)}
        open={more}
      >
        <summary>{t("newConversation.more")}</summary>
        <div className={styles.pair}>
          <Field id="wx-ticket-create-owner" label={t("ticketExtras.owner")}>
            {(field) => (
              <select
                {...field}
                disabled={disabled}
                onChange={(event) => setOwner(event.target.value)}
                value={owner}
              >
                <option value="">{t("ticketExtras.unassigned")}</option>
                {options.owners.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            error={shown.state}
            id="wx-ticket-create-state"
            label={t("ticketExtras.state")}
          >
            {(field) => (
              <select
                {...field}
                disabled={disabled}
                onChange={(event) => setState(event.target.value)}
                required
                value={state}
              >
                <option value="">{t("ticketExtras.chooseState")}</option>
                {options.states.map((item) => (
                  <option key={item.id} value={item.id}>
                    {t(
                      item.closed ? "ticketExtras.closed" : "ticketExtras.open",
                    )}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      </details>
      {creation.error ? (
        <p className={styles.alert} role="alert">
          {creation.error}
        </p>
      ) : null}
      <Button
        className={styles.submit}
        disabled={disabled}
        loading={creation.busy}
        type="submit"
        variant="primary"
      >
        {t(
          internal
            ? "newConversation.createCase"
            : "newConversation.createCaseEmail",
        )}
      </Button>
    </form>
  );
}
