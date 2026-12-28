"use client";
import { busyButton } from "../design-system/primitives";

import { useEffect, useRef, useState } from "react";
import { boundedTextProblem } from "../../packages/core/src/operator-field-rules.ts";
import { EditorField, EditorForm } from "../EditorForm";
import { type Row, State, isolate, actionParts } from "./shared";
import { useI18n } from "../I18nProvider";
import { Card } from "../design-system/kit";
import styles from "./bots.module.css";
import { ModalDialog, InlineConfirmation } from "../ModalDialog";
import { isAbortError } from "../../lib/bot-conversations";
import {
  operatorResponseFailure,
  type CodedOperatorError,
  type OperatorFailure,
} from "../../lib/operator-ui";
type ActionQualification = {
  qualificationId?: string;
  state: "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "OUTCOME_UNKNOWN";
  outcome: null | "SUCCESS" | "ERROR" | "TIMEOUT" | "OUTCOME_UNKNOWN";
};

function qualificationResponse(value: unknown): ActionQualification {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Qualification response is invalid");
  const response = value as Record<string, unknown>;
  const states = new Set([
    "QUEUED",
    "RUNNING",
    "SUCCEEDED",
    "FAILED",
    "OUTCOME_UNKNOWN",
  ]);
  const outcomes = new Set(["SUCCESS", "ERROR", "TIMEOUT", "OUTCOME_UNKNOWN"]);
  if (!states.has(String(response.state)))
    throw new Error("Qualification state is invalid");
  const outcome = response.outcome == null ? null : String(response.outcome);
  if (outcome !== null && !outcomes.has(outcome))
    throw new Error("Qualification outcome is invalid");
  return {
    qualificationId:
      typeof response.qualificationId === "string"
        ? response.qualificationId
        : undefined,
    state: String(response.state) as ActionQualification["state"],
    outcome: outcome as ActionQualification["outcome"],
  };
}

function qualificationMessage(qualification: ActionQualification) {
  if (qualification.outcome === "SUCCESS")
    return "plugins.qualification.success";
  if (qualification.outcome === "TIMEOUT")
    return "plugins.qualification.timeout";
  if (
    qualification.outcome === "OUTCOME_UNKNOWN" ||
    qualification.state === "OUTCOME_UNKNOWN"
  )
    return "plugins.qualification.unknown";
  if (qualification.outcome === "ERROR" || qualification.state === "FAILED")
    return "plugins.qualification.failed";
  return "plugins.qualification.inProgress";
}

function qualificationTone(qualification: ActionQualification) {
  if (qualification.outcome === "SUCCESS") return "success";
  if (qualification.state === "QUEUED" || qualification.state === "RUNNING")
    return "";
  return "error";
}

const QUALIFICATION_POLL_HORIZON_MS = 75_000;

const QUALIFICATION_POLL_INTERVAL_MS = 1_000;

const QUALIFICATION_POLL_MAX_BACKOFF_MS = 5_000;

function retryableQualificationStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

function abortableDelay(milliseconds: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("Request aborted", "AbortError"));
    };
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, milliseconds);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

type FieldRow = { key: string; value: string };

const fieldRows = (value: unknown): FieldRow[] => {
  const rows =
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value as Record<string, unknown>).map(([key, item]) => ({
          key,
          value: String(item ?? ""),
        }))
      : [];
  return rows.length ? rows : [{ key: "", value: "" }];
};

const fieldRecord = (rows: FieldRow[]) =>
  Object.fromEntries(
    rows
      .filter((row) => row.key.trim())
      .map((row) => [row.key.trim(), row.value]),
  );

function FieldRows({
  rows,
  setRows,
  addLabel,
  keyLabel,
  valueLabel,
  removeLabel,
}: {
  rows: FieldRow[];
  setRows: React.Dispatch<React.SetStateAction<FieldRow[]>>;
  addLabel: string;
  keyLabel: string;
  valueLabel: string;
  removeLabel: string;
}) {
  return (
    <div>
      {rows.map((row, index) => (
        <div className="rule-command-input" key={index}>
          <input
            aria-label={keyLabel}
            placeholder={keyLabel}
            maxLength={128}
            value={row.key}
            onChange={(event) =>
              setRows((current) =>
                current.map((item, itemIndex) =>
                  itemIndex === index
                    ? { ...item, key: event.target.value }
                    : item,
                ),
              )
            }
          />
          <input
            aria-label={valueLabel}
            placeholder={valueLabel}
            maxLength={1000}
            value={row.value}
            onChange={(event) =>
              setRows((current) =>
                current.map((item, itemIndex) =>
                  itemIndex === index
                    ? { ...item, value: event.target.value }
                    : item,
                ),
              )
            }
          />
          <button
            type="button"
            className="button small secondary"
            aria-label={removeLabel}
            disabled={rows.length === 1}
            onClick={() =>
              setRows((current) =>
                current.filter((_, itemIndex) => itemIndex !== index),
              )
            }
          >
            ×
          </button>
        </div>
      ))}
      <button
        type="button"
        className="text-button"
        onClick={() =>
          setRows((current) => [...current, { key: "", value: "" }])
        }
      >
        {addLabel}
      </button>
    </div>
  );
}

export function ToolForm({
  row,
  integrations,
  saving,
  mutationError,
  mutationHeaders,
  cancel,
  save,
  restore,
}: {
  row: Row;
  integrations: Row[];
  saving: boolean;
  mutationError: OperatorFailure | null;
  mutationHeaders: Record<string, string>;
  cancel: () => void;
  save: (body: Record<string, unknown>, credential: string) => Promise<void>;
  restore: (
    actionKey: string,
    revision: number,
    expectedRevision: number,
  ) => Promise<void>;
}) {
  const { t } = useI18n();
  const originalKey = String(row.action_key ?? "");
  const initialParts = actionParts(originalKey);
  const [pluginKey, setPluginKey] = useState(initialParts.plugin);
  const [actionKey, setActionKey] = useState(initialParts.action);
  const [name, setName] = useState(String(row.name ?? ""));
  const [kind, setKind] = useState(String(row.kind ?? "HTTP_JSON"));
  const [endpoint, setEndpoint] = useState(
    String(row.endpoint_url ?? "https://"),
  );
  const [method, setMethod] = useState(String(row.http_method ?? "POST"));
  const [auth, setAuth] = useState(String(row.auth_scheme ?? "NONE"));
  const existingSecretReference = String(row.secret_reference ?? "");
  const connectedIntegrations = integrations.filter(
    (integration) =>
      integration.provider === "NOTION" &&
      integration.state === "CONNECTED" &&
      integration.binding_reference,
  );
  const [integrationReference, setIntegrationReference] = useState(
    connectedIntegrations.some(
      (integration) =>
        integration.binding_reference === existingSecretReference,
    )
      ? existingSecretReference
      : "",
  );
  const [credential, setCredential] = useState("");
  const [state, setState] = useState(String(row.state ?? "PAUSED"));
  const [timeoutMs, setTimeoutMs] = useState(Number(row.timeout_ms ?? 5000));
  const [maxResponseBytes, setMaxResponseBytes] = useState(
    Number(row.max_response_bytes ?? 262144),
  );
  const [headerRows, setHeaderRows] = useState(() => fieldRows(row.headers));
  const [mappingRows, setMappingRows] = useState(() =>
    fieldRows(row.response_mapping),
  );
  const [qualificationInputs, setQualificationInputs] = useState<FieldRow[]>([
    { key: "", value: "" },
  ]);
  const [error, setError] = useState<string | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [qualification, setQualification] =
    useState<ActionQualification | null>(null);
  const [qualificationError, setQualificationError] =
    useState<CodedOperatorError | null>(null);
  const [qualificationStatusUnavailable, setQualificationStatusUnavailable] =
    useState(false);
  const [qualifying, setQualifying] = useState(false);
  const qualificationRequest = useRef<AbortController | null>(null);
  const qualificationKey = useRef<string | null>(null);
  const [revisions, setRevisions] = useState<Row[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const [restoreRevision, setRestoreRevision] = useState<number | null>(null);
  useEffect(() => () => qualificationRequest.current?.abort(), []);
  useEffect(() => {
    if (!row.id) return;
    const controller = new AbortController();
    void fetch(
      `/api/bot-flows/actions/${encodeURIComponent(originalKey)}/revisions`,
      { cache: "no-store", signal: controller.signal },
    )
      .then(async (response) => {
        if (!response.ok) throw new Error();
        setRevisions((await response.json()) as Row[]);
        setHistoryError(false);
      })
      .catch((problem) => {
        if (!isAbortError(problem)) setHistoryError(true);
      });
    return () => controller.abort();
  }, [originalKey, row.id]);
  const [initialSnapshot] = useState(() =>
    JSON.stringify({
      pluginKey,
      actionKey,
      name,
      kind,
      endpoint,
      method,
      auth,
      integrationReference,
      state,
      timeoutMs,
      maxResponseBytes,
      headerRows,
      mappingRows,
    }),
  );
  const dirty =
    initialSnapshot !==
      JSON.stringify({
        pluginKey,
        actionKey,
        name,
        kind,
        endpoint,
        method,
        auth,
        integrationReference,
        state,
        timeoutMs,
        maxResponseBytes,
        headerRows,
        mappingRows,
      }) || credential.length > 0;
  useEffect(() => {
    if (!dirty) return;
    const protectDraft = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", protectDraft);
    return () => window.removeEventListener("beforeunload", protectDraft);
  }, [dirty]);
  const requestClose = () => {
    if (saving) return;
    if (dirty) {
      setConfirmClose(true);
      return;
    }
    cancel();
  };
  const capabilities =
    row.capabilities &&
    typeof row.capabilities === "object" &&
    !Array.isArray(row.capabilities)
      ? (row.capabilities as Row)
      : {};
  const qualificationSupported =
    row.qualification_supported === true &&
    row.state === "ACTIVE" &&
    capabilities.retry_semantics === "REPLAY_SAFE" &&
    Boolean(row.id);
  const qualificationPending =
    qualification?.state === "QUEUED" || qualification?.state === "RUNNING";
  const qualify = async () => {
    if (!qualificationSupported || dirty || qualifying) return;
    qualificationRequest.current?.abort();
    const controller = new AbortController();
    qualificationRequest.current = controller;
    setQualifying(true);
    setQualificationError(null);
    setQualificationStatusUnavailable(false);
    const actionPath = encodeURIComponent(originalKey);
    try {
      let queued =
        qualificationPending && qualification?.qualificationId
          ? qualification
          : null;
      if (!queued) {
        setQualification({ state: "QUEUED", outcome: null });
        qualificationKey.current ??= crypto.randomUUID();
        const response = await fetch(
          `/api/bot-flows/actions/${actionPath}/qualifications`,
          {
            method: "POST",
            headers: {
              ...mutationHeaders,
              "idempotency-key": qualificationKey.current,
            },
            body: JSON.stringify({
              expectedRevision: Number(
                row.active_action_revision ?? row.revision,
              ),
              input: fieldRecord(qualificationInputs),
            }),
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          setQualificationError(
            await operatorResponseFailure(
              response,
              t("plugins.qualification.failed"),
            ),
          );
          setQualification({ state: "FAILED", outcome: "ERROR" });
          return;
        }
        queued = qualificationResponse(await response.json());
        qualificationKey.current = null;
      }
      if (!queued.qualificationId)
        throw new Error("Qualification ID is missing");
      setQualification(queued);
      const deadline = Date.now() + QUALIFICATION_POLL_HORIZON_MS;
      let pollDelay = QUALIFICATION_POLL_INTERVAL_MS;
      let statusUnavailable = false;
      while (Date.now() < deadline && !controller.signal.aborted) {
        await abortableDelay(
          Math.min(pollDelay, deadline - Date.now()),
          controller.signal,
        );
        if (document.visibilityState !== "visible") continue;
        try {
          const statusResponse = await fetch(
            `/api/bot-flows/actions/${actionPath}/qualifications/${encodeURIComponent(queued.qualificationId)}`,
            {
              cache: "no-store",
              signal: controller.signal,
            },
          );
          if (!statusResponse.ok) {
            if (!retryableQualificationStatus(statusResponse.status)) {
              setQualificationStatusUnavailable(true);
              return;
            }
            statusUnavailable = true;
            pollDelay = Math.min(
              pollDelay * 2,
              QUALIFICATION_POLL_MAX_BACKOFF_MS,
            );
            continue;
          }
          statusUnavailable = false;
          pollDelay = QUALIFICATION_POLL_INTERVAL_MS;
          const status = qualificationResponse(await statusResponse.json());
          setQualification(status);
          if (
            status.state === "SUCCEEDED" ||
            status.state === "FAILED" ||
            status.state === "OUTCOME_UNKNOWN"
          )
            return;
        } catch (problem) {
          if (controller.signal.aborted || isAbortError(problem)) throw problem;
          statusUnavailable = true;
          pollDelay = Math.min(
            pollDelay * 2,
            QUALIFICATION_POLL_MAX_BACKOFF_MS,
          );
        }
      }
      if (!controller.signal.aborted && statusUnavailable)
        setQualificationStatusUnavailable(true);
    } catch (problem) {
      if (!controller.signal.aborted && !isAbortError(problem))
        setQualificationStatusUnavailable(true);
    } finally {
      if (qualificationRequest.current === controller)
        qualificationRequest.current = null;
      setQualifying(false);
    }
  };
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      const headerMap = fieldRecord(headerRows);
      const responseMap = fieldRecord(mappingRows);
      const uniqueKeys = (rows: FieldRow[]) => {
        const keys = rows
          .filter((row) => row.key.trim())
          .map((row) => row.key.trim());
        return new Set(keys).size === keys.length;
      };
      if (!uniqueKeys(headerRows) || !uniqueKeys(mappingRows))
        throw new Error();
      setError(null);
      void save(
        {
          actionKey: row.id ? originalKey : `${pluginKey}.${actionKey}`,
          name,
          kind,
          endpointUrl: endpoint,
          httpMethod: method,
          authScheme: auth,
          secretReference:
            auth === "BEARER"
              ? integrationReference || existingSecretReference || null
              : null,
          headers: headerMap,
          responseMapping: responseMap,
          timeoutMs,
          maxResponseBytes,
          state,
          expectedRevision: row.revision == null ? null : Number(row.revision),
        },
        auth === "BEARER" && !integrationReference ? credential : "",
      );
    } catch {
      setError(t("bot.actionForm.jsonError"));
    }
  };
  return (
    <ModalDialog
      className="modal-backdrop"
      close={requestClose}
      aria-labelledby="plugin-action-dialog-title"
    >
      <EditorForm
        className={`modal plugin-action-form bot-action-form ${styles.tool}`}
        data-unsaved={dirty || undefined}
        onRevealInvalid={(field) => {
          if (field.closest("details")) setAdvanced(true);
        }}
        onSubmit={submit}
      >
        <div className="modal-head">
          <div>
            <h2 id="plugin-action-dialog-title">
              {t(row.id ? "bot.actionForm.configure" : "bot.actionForm.new")}
            </h2>
          </div>
          <button
            type="button"
            aria-label={t("plugins.form.close")}
            onClick={requestClose}
          >
            ×
          </button>
        </div>
        {confirmClose ? (
          <InlineConfirmation
            className="inline-warning"
            aria-labelledby="plugin-action-discard-title"
            cancel={() => setConfirmClose(false)}
          >
            <strong id="plugin-action-discard-title">
              {t("plugins.form.discardTitle")}
            </strong>
            <p>{t("plugins.form.discardBody")}</p>
            <div className="bot-form-actions">
              <button
                type="button"
                className="button secondary"
                data-inline-confirm-initial-focus
                onClick={() => setConfirmClose(false)}
              >
                {t("plugins.form.keepEditing")}
              </button>
              <button type="button" className="button" onClick={cancel}>
                {t("plugins.form.discard")}
              </button>
            </div>
          </InlineConfirmation>
        ) : (
          <>
            {mutationError ? (
              <div
                className="settings-feedback error bot-feedback"
                role="alert"
              >
                <span aria-hidden="true">!</span>
                <p>{mutationError.message}</p>
                {mutationError.code === "REAUTHENTICATION_REQUIRED" ? (
                  <a
                    className="button small secondary"
                    href="/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dplugins"
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t("plugins.form.reauthenticate")}
                    <span className="sr-only">
                      {" "}
                      {t("plugins.form.opensInNewTab")}
                    </span>
                  </a>
                ) : null}
              </div>
            ) : null}
            {error ? (
              <p
                id="bot-action-json-error"
                className="bot-inline-error"
                role="alert"
              >
                {error}
              </p>
            ) : null}
            <div className={styles.toolColumns}>
              <div className={styles.stack}>
                <Card>
                  <div className="bot-form-grid">
                    <EditorField
                      label={t("bot.actionForm.name")}
                      problem={
                        boundedTextProblem(name, 160) === "control"
                          ? t("common.forms.controlCharacters")
                          : null
                      }
                    >
                      <input
                        id="bot-action-name"
                        required
                        maxLength={160}
                        value={name}
                        onChange={(event) => setName(event.target.value)}
                      />
                    </EditorField>
                    <label htmlFor="bot-action-kind">
                      {t("bot.actionForm.connector")}
                      <select
                        id="bot-action-kind"
                        value={kind}
                        onChange={(event) => {
                          setKind(event.target.value);
                          if (event.target.value !== "NOTION_CREATE_PAGE")
                            setIntegrationReference("");
                          if (event.target.value === "NOTION_CREATE_PAGE") {
                            setEndpoint("https://api.notion.com/v1/pages");
                            setMethod("POST");
                            setAuth("BEARER");
                          }
                        }}
                      >
                        <option value="HTTP_JSON">
                          {t("bot.actionForm.http")}
                        </option>
                        <option value="NOTION_CREATE_PAGE">
                          {t("bot.actionForm.notion")}
                        </option>
                      </select>
                    </label>
                    <EditorField
                      label={t("plugins.form.pluginKey")}
                      help={t("plugins.form.pluginKeyHelp")}
                      formatError={t("automation.fields.key")}
                    >
                      <input
                        id="bot-plugin-key"
                        data-modal-initial-focus
                        required
                        dir="ltr"
                        pattern={"[a-z][a-z0-9_\\-]{0,63}"}
                        value={pluginKey}
                        readOnly={Boolean(row.id)}
                        onChange={(event) => setPluginKey(event.target.value)}
                      />
                    </EditorField>
                    <EditorField
                      label={t("plugins.form.actionKey")}
                      help={t("plugins.form.actionKeyHelp", {
                        key: `${pluginKey || "plugin"}.${actionKey || "action"}`,
                      })}
                      formatError={t("automation.fields.actionKey")}
                      problem={
                        !row.id && `${pluginKey}.${actionKey}`.length > 128
                          ? t("plugins.form.keyTooLong")
                          : null
                      }
                    >
                      <input
                        id="bot-action-key"
                        required
                        dir="ltr"
                        pattern={"[a-z][a-z0-9_.\\-]{0,63}"}
                        value={actionKey}
                        readOnly={Boolean(row.id)}
                        onChange={(event) => setActionKey(event.target.value)}
                      />
                    </EditorField>
                    <EditorField
                      className="bot-form-wide"
                      label={t("bot.actionForm.endpoint")}
                    >
                      <input
                        id="bot-action-endpoint"
                        required
                        type="url"
                        dir="ltr"
                        pattern="https://.*"
                        value={endpoint}
                        readOnly={kind === "NOTION_CREATE_PAGE"}
                        onChange={(event) => setEndpoint(event.target.value)}
                      />
                    </EditorField>
                    <label htmlFor="bot-action-method">
                      {t("bot.actionForm.method")}
                      <select
                        id="bot-action-method"
                        value={method}
                        disabled={kind === "NOTION_CREATE_PAGE"}
                        onChange={(event) => setMethod(event.target.value)}
                      >
                        <option>GET</option>
                        <option>POST</option>
                      </select>
                    </label>
                    <label htmlFor="bot-action-auth">
                      {t("bot.actionForm.auth")}
                      <select
                        id="bot-action-auth"
                        value={auth}
                        disabled={kind === "NOTION_CREATE_PAGE"}
                        onChange={(event) => setAuth(event.target.value)}
                      >
                        <option value="NONE">{t("bot.actionForm.none")}</option>
                        <option value="BEARER">
                          {t("bot.actionForm.bearer")}
                        </option>
                      </select>
                    </label>
                    {kind === "NOTION_CREATE_PAGE" ? (
                      <label htmlFor="bot-action-integration">
                        {t("plugins.form.connectedAccount")}
                        <select
                          id="bot-action-integration"
                          value={integrationReference}
                          onChange={(event) =>
                            setIntegrationReference(event.target.value)
                          }
                        >
                          <option value="">
                            {t("plugins.form.chooseConnectedAccount")}
                          </option>
                          {connectedIntegrations.map((integration) => (
                            <option
                              key={String(integration.id)}
                              value={String(integration.binding_reference)}
                            >
                              {String(integration.display_name)}
                            </option>
                          ))}
                        </select>
                        <small>
                          {connectedIntegrations.length
                            ? t("plugins.form.connectedAccountHelp")
                            : t("plugins.form.connectAccountHelp")}
                        </small>
                        <a
                          className="text-button"
                          href="/app?view=connections"
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t("plugins.form.manageConnections")}
                          <span className="sr-only">
                            {" "}
                            {t("plugins.form.opensInNewTab")}
                          </span>
                        </a>
                      </label>
                    ) : null}
                    {auth === "BEARER" && !integrationReference ? (
                      <EditorField
                        label={t("plugins.form.credential")}
                        help={t(
                          existingSecretReference
                            ? "plugins.form.credentialRotateHelp"
                            : "plugins.form.credentialHelp",
                        )}
                        problem={
                          !credential && !existingSecretReference
                            ? t("plugins.form.credentialRequired")
                            : credential &&
                                (credential.length < 16 ||
                                  boundedTextProblem(credential, 4096))
                              ? t("automation.fields.credential")
                              : null
                        }
                      >
                        <input
                          id="bot-action-credential"
                          type="password"
                          autoComplete="new-password"
                          required={
                            auth === "BEARER" && !existingSecretReference
                          }
                          disabled={auth !== "BEARER"}
                          minLength={16}
                          maxLength={4096}
                          value={credential}
                          onChange={(event) =>
                            setCredential(event.target.value)
                          }
                        />
                      </EditorField>
                    ) : null}
                    <label htmlFor="bot-action-state">
                      {t("bot.actionForm.availability")}
                      <select
                        id="bot-action-state"
                        value={state}
                        onChange={(event) => setState(event.target.value)}
                      >
                        <option value="PAUSED">
                          {t("automation.status.paused")}
                        </option>
                        <option value="ACTIVE">
                          {t("automation.status.active")}
                        </option>
                      </select>
                    </label>
                  </div>
                </Card>
                {/* A rejected field opens this section so focus can reach it. */}
                <details
                  className={styles.moreOptions}
                  open={advanced}
                  onToggle={(event) => setAdvanced(event.currentTarget.open)}
                >
                  <summary>{t("botList.tool.more")}</summary>
                  <div className="bot-form-grid">
                    <fieldset className="bot-form-wide">
                      <legend>{t("bot.actionForm.headers")}</legend>
                      <FieldRows
                        rows={headerRows}
                        setRows={setHeaderRows}
                        addLabel={t("plugins.form.addHeader")}
                        keyLabel={t("plugins.form.headerName")}
                        valueLabel={t("plugins.form.headerValue")}
                        removeLabel={t("plugins.form.removeField")}
                      />
                    </fieldset>
                    <EditorField label={t("bot.actionForm.timeout")}>
                      <input
                        id="bot-action-timeout"
                        required
                        type="number"
                        min={1000}
                        max={10000}
                        step={1000}
                        value={timeoutMs}
                        onChange={(event) =>
                          setTimeoutMs(Number(event.target.value))
                        }
                      />
                    </EditorField>
                    <EditorField label={t("bot.actionForm.responseLimit")}>
                      <input
                        id="bot-action-response-limit"
                        required
                        type="number"
                        min={1024}
                        max={1048576}
                        step={1024}
                        value={maxResponseBytes}
                        onChange={(event) =>
                          setMaxResponseBytes(Number(event.target.value))
                        }
                      />
                    </EditorField>
                  </div>
                </details>
                <Card>
                  <div className="bot-form-grid">
                    <fieldset className="bot-form-wide">
                      <legend>{t("bot.actionForm.mapping")}</legend>
                      <FieldRows
                        rows={mappingRows}
                        setRows={setMappingRows}
                        addLabel={t("plugins.form.addMapping")}
                        keyLabel={t("plugins.form.variableName")}
                        valueLabel={t("plugins.form.jsonPointer")}
                        removeLabel={t("plugins.form.removeField")}
                      />
                      <small>
                        {t("bot.actionForm.mappingHelp", {
                          example: isolate("/order/status"),
                        })}
                      </small>
                    </fieldset>
                  </div>
                </Card>
              </div>
              {row.id ? (
                <div className={styles.stack}>
                  <section
                    className={`connection-detail-section ${styles.toolSide}`}
                    aria-labelledby="plugin-qualification-title"
                  >
                    <div className="connection-detail-section-head">
                      <div>
                        <h3 id="plugin-qualification-title">
                          {t("plugins.qualification.title")}
                        </h3>
                        {qualificationSupported ? null : (
                          <p>{t("plugins.qualification.unavailable")}</p>
                        )}
                      </div>
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={
                          !qualificationSupported || dirty || qualifying
                        }
                        onClick={() => void qualify()}
                      >
                        {t(
                          qualifying
                            ? "plugins.qualification.running"
                            : qualificationPending
                              ? "plugins.qualification.checkStatus"
                              : "plugins.qualification.run",
                        )}
                      </button>
                    </div>
                    <FieldRows
                      rows={qualificationInputs}
                      setRows={setQualificationInputs}
                      addLabel={t("plugins.qualification.addInput")}
                      keyLabel={t("plugins.qualification.inputName")}
                      valueLabel={t("plugins.qualification.inputValue")}
                      removeLabel={t("plugins.form.removeField")}
                    />
                    {dirty ? (
                      <p className="inline-warning">
                        {t("plugins.qualification.saveFirst")}
                      </p>
                    ) : null}
                    {qualificationError ? (
                      <div
                        className="settings-feedback error bot-feedback"
                        role="alert"
                      >
                        <span aria-hidden="true">!</span>
                        <p>{qualificationError.message}</p>
                        {qualificationError.code ===
                        "REAUTHENTICATION_REQUIRED" ? (
                          <a
                            className="button small secondary"
                            href="/auth/login?step_up=privileged&return_to=%2Fapp%3Fview%3Dplugins"
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {t("plugins.form.reauthenticate")}
                            <span className="sr-only">
                              {" "}
                              {t("plugins.form.opensInNewTab")}
                            </span>
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                    {!dirty && !qualificationError && qualification ? (
                      <div
                        className={`settings-feedback bot-feedback ${qualificationStatusUnavailable ? "error" : qualificationTone(qualification)}`}
                        role={
                          qualificationStatusUnavailable ||
                          (qualification.state !== "QUEUED" &&
                            qualification.state !== "RUNNING" &&
                            qualification.outcome !== "SUCCESS")
                            ? "alert"
                            : "status"
                        }
                        aria-live="polite"
                      >
                        <span aria-hidden="true">
                          {qualification.outcome === "SUCCESS"
                            ? "✓"
                            : qualification.state === "QUEUED" ||
                                qualification.state === "RUNNING"
                              ? "…"
                              : "!"}
                        </span>
                        <p>
                          {t(
                            qualificationStatusUnavailable
                              ? "plugins.qualification.statusUnavailable"
                              : qualificationMessage(qualification),
                          )}
                        </p>
                      </div>
                    ) : null}
                  </section>
                  <section
                    className={`connection-detail-section ${styles.toolSide}`}
                    aria-labelledby="plugin-history-title"
                  >
                    <div className="connection-detail-section-head">
                      <div>
                        <h3 id="plugin-history-title">
                          {t("plugins.history.title")}
                        </h3>
                      </div>
                    </div>
                    {historyError ? (
                      <p className="bot-inline-error" role="alert">
                        {t("plugins.history.unavailable")}
                      </p>
                    ) : null}
                    {revisions.length ? (
                      <ol className="plugin-revision-list">
                        {revisions.map((revision) => (
                          <li key={String(revision.id)}>
                            <span>
                              <b>
                                {t("bot.actions.revision", {
                                  revision: Number(revision.revision),
                                })}
                              </b>
                              <small>{String(revision.name)}</small>
                            </span>
                            <State value={revision.state} />
                            {revision.active === true ? (
                              <span className="tag">
                                {t("plugins.history.current")}
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="button secondary small"
                                disabled={
                                  dirty || saving || restoreRevision !== null
                                }
                                onClick={() =>
                                  setRestoreRevision(Number(revision.revision))
                                }
                              >
                                {t("plugins.history.restore")}
                              </button>
                            )}
                          </li>
                        ))}
                      </ol>
                    ) : !historyError ? (
                      <p className="muted">{t("plugins.history.loading")}</p>
                    ) : null}
                    {restoreRevision !== null ? (
                      <InlineConfirmation
                        busy={saving}
                        className="inline-warning"
                        aria-labelledby="plugin-restore-title"
                        cancel={() => setRestoreRevision(null)}
                      >
                        <strong id="plugin-restore-title">
                          {t("plugins.history.confirmTitle", {
                            revision: restoreRevision,
                          })}
                        </strong>
                        <p>{t("plugins.history.confirmBody")}</p>
                        <div className="bot-form-actions">
                          <button
                            type="button"
                            className="button secondary"
                            data-inline-confirm-initial-focus
                            disabled={saving}
                            {...busyButton(saving)}
                            onClick={() => setRestoreRevision(null)}
                          >
                            {t("automation.common.cancel")}
                          </button>
                          <button
                            type="button"
                            className="button"
                            disabled={saving}
                            {...busyButton(saving)}
                            onClick={() =>
                              void restore(
                                originalKey,
                                restoreRevision,
                                Number(row.revision),
                              )
                            }
                          >
                            {t("plugins.history.confirm")}
                          </button>
                        </div>
                      </InlineConfirmation>
                    ) : null}
                  </section>
                </div>
              ) : null}
            </div>
            <div className="bot-form-actions modal-actions">
              <button
                type="button"
                className="button secondary"
                data-modal-cancel
                onClick={requestClose}
              >
                {t("automation.common.cancel")}
              </button>
              <button
                className="button primary"
                disabled={saving || qualifying}
              >
                {t(saving ? "bot.command.saving" : "bot.actionForm.save")}
              </button>
            </div>
          </>
        )}
      </EditorForm>
    </ModalDialog>
  );
}
