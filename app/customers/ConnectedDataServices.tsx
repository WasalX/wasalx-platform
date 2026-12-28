"use client";
import { busyButton } from "../design-system/primitives";

import { useCallback, useEffect, useRef, useState } from "react";
import { operatorResponseFailure } from "../../lib/operator-ui";
import { EmptyNote, IconTile } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { useVisibleRefresh } from "../use-visible-refresh";
import {
  operatorError,
  routingCapabilitiesData,
  routingIntegrationData,
  sourceKindLabel,
  State,
  type IntegrationCallbackHint,
  type OperatorError,
  type RoutingCredentialForm,
  type RoutingIntegration,
} from "./shared";
import styles from "./customers.module.css";

const pendingDataConnectionKey = "wasalx:pending-data-connection";
export function ConnectedDataServices({
  canWrite,
  mutationHeaders,
}: {
  canWrite: boolean;
  mutationHeaders: Record<string, string>;
}) {
  const { direction, locale, t } = useI18n();
  const requestError = useCallback(
    (status: number) => t("automation.common.requestFailed", { status }),
    [t],
  );
  const [integrations, setIntegrations] = useState<RoutingIntegration[]>([]);
  const [externalConnectorsEnabled, setExternalConnectorsEnabled] =
    useState(false);
  const [notionOAuthEnabled, setNotionOAuthEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [connecting, setConnecting] = useState(false);
  const [credentialForm, setCredentialForm] =
    useState<RoutingCredentialForm | null>(null);
  const [savingCredential, setSavingCredential] = useState(false);
  const [testingCredential, setTestingCredential] = useState<string | null>(
    null,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<OperatorError | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const callbackHint = useRef<IntegrationCallbackHint | null>(null);
  const loadController = useRef<AbortController | null>(null);
  const loadSequence = useRef(0);
  const credentialOperation = useRef<{
    fingerprint: string;
    key: string;
  } | null>(null);
  const credentialTestKeys = useRef(new Map<string, string>());
  const load = useCallback(
    async (background = false, sourceSignal?: AbortSignal) => {
      const sequence = ++loadSequence.current;
      loadController.current?.abort();
      const controller = new AbortController();
      loadController.current = controller;
      const abortFromSource = () => controller.abort();
      if (sourceSignal?.aborted) abortFromSource();
      else
        sourceSignal?.addEventListener("abort", abortFromSource, {
          once: true,
        });
      const isCurrent = () =>
        !controller.signal.aborted && sequence === loadSequence.current;
      if (isCurrent() && !background) {
        setLoading(true);
        setError(null);
      }
      try {
        const [capabilities, rows] = await Promise.all([
          routingCapabilitiesData(requestError, controller.signal),
          routingIntegrationData(requestError, controller.signal),
        ]);
        if (!isCurrent()) return;
        setExternalConnectorsEnabled(capabilities.externalConnectorsEnabled);
        setNotionOAuthEnabled(capabilities.notionOAuthEnabled);
        setIntegrations(rows);
        const hint = callbackHint.current;
        if (hint?.result === "failed") {
          callbackHint.current = null;
          forgetPendingDataConnection();
          setNotice(null);
          setError({
            message: t("routing.errors.integrationCallback"),
            code: null,
          });
        } else if (hint?.result === "refresh") {
          const connected =
            Boolean(hint.integrationId) &&
            rows.some(
              (row) =>
                row.id === hint.integrationId && row.state === "CONNECTED",
            );
          if (connected) {
            callbackHint.current = null;
            forgetPendingDataConnection();
            setError(null);
            setNotice(t("routing.notice.integrationConnected"));
          } else {
            setNotice(null);
            setError({
              message: t("routing.errors.integrationNotReady"),
              code: null,
            });
          }
        }
      } catch {
        if (isCurrent())
          setError({
            message: t("routing.errors.integrationStatus"),
            code: null,
          });
      } finally {
        sourceSignal?.removeEventListener("abort", abortFromSource);
        if (loadController.current === controller)
          loadController.current = null;
        if (isCurrent()) setLoading(false);
      }
    },
    [requestError, t],
  );
  useEffect(() => {
    const url = new URL(window.location.href);
    const result = url.searchParams.get("routingIntegration");
    if (result === "refresh" || result === "failed") {
      callbackHint.current = {
        result,
        integrationId: readPendingDataConnection(),
      };
      url.searchParams.delete("routingIntegration");
      window.history.replaceState(window.history.state, "", url);
    }
    const timer = window.setTimeout(() => void load(), 0);
    return () => {
      window.clearTimeout(timer);
      loadController.current?.abort();
    };
  }, [load]);
  useVisibleRefresh(
    (signal) => load(true, signal),
    !loading && !refreshing && !connecting,
  );
  const refresh = async () => {
    setRefreshing(true);
    try {
      await load(true);
    } finally {
      setRefreshing(false);
    }
  };
  const connectNotion = async (integrationId?: string) => {
    loadController.current?.abort();
    setConnecting(true);
    setError(null);
    setNotice(null);
    callbackHint.current = null;
    try {
      const response = await fetch(
        "/api/client-routing/integrations/notion/start",
        {
          method: "POST",
          headers: mutationHeaders,
          body: JSON.stringify({ integrationId }),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          t("routing.errors.integration"),
        );
      const value = (await response.json()) as {
        authorizationUrl?: unknown;
        integrationId?: unknown;
      };
      if (
        typeof value.authorizationUrl !== "string" ||
        typeof value.integrationId !== "string"
      )
        throw new Error(t("routing.errors.integration"));
      rememberPendingDataConnection(value.integrationId);
      window.location.assign(value.authorizationUrl);
    } catch (problem) {
      forgetPendingDataConnection();
      setError(operatorError(problem, t("routing.errors.integration"), locale));
      setConnecting(false);
    }
  };
  const newCredential = (provider: "ZOHO" | "HTTP_JSON") => {
    setError(null);
    setNotice(null);
    setCredentialForm({
      integrationId: null,
      provider,
      displayName: "",
      authScheme: "BEARER",
      credential: "",
      expectedRevision: null,
    });
  };
  const editCredential = (integration: RoutingIntegration) => {
    if (integration.provider === "NOTION") return;
    setError(null);
    setNotice(null);
    setCredentialForm({
      integrationId: integration.id,
      provider: integration.provider,
      displayName: integration.display_name,
      authScheme: integration.auth_scheme,
      credential: "",
      expectedRevision: integration.revision,
    });
  };
  const saveCredential = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!credentialForm) return;
    const fingerprint = JSON.stringify(credentialForm);
    if (credentialOperation.current?.fingerprint !== fingerprint)
      credentialOperation.current = { fingerprint, key: crypto.randomUUID() };
    setSavingCredential(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        "/api/client-routing/integrations/credential",
        {
          method: "POST",
          headers: {
            ...mutationHeaders,
            "idempotency-key": credentialOperation.current.key,
          },
          body: fingerprint,
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      credentialOperation.current = null;
      setCredentialForm(null);
      setNotice(
        t(
          credentialForm.integrationId
            ? "routing.notice.credentialUpdated"
            : "routing.notice.credentialConnected",
        ),
      );
      await load(true);
    } catch (problem) {
      setError(operatorError(problem, t("routing.errors.credential"), locale));
    } finally {
      setSavingCredential(false);
    }
  };
  const testCredential = async (integration: RoutingIntegration) => {
    const intent = `${integration.id}:${integration.revision}`;
    const key = credentialTestKeys.current.get(intent) ?? crypto.randomUUID();
    credentialTestKeys.current.set(intent, key);
    setTestingCredential(integration.id);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch(
        `/api/client-routing/integrations/${encodeURIComponent(integration.id)}/test`,
        {
          method: "POST",
          headers: { ...mutationHeaders, "idempotency-key": key },
          body: JSON.stringify({ expectedRevision: integration.revision }),
        },
      );
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          requestError(response.status),
        );
      credentialTestKeys.current.delete(intent);
      setNotice(t("routing.notice.credentialTestRequested"));
      await load(true);
    } catch (problem) {
      setError(
        operatorError(
          problem,
          integration.source_id
            ? t("routing.errors.credentialTest")
            : t("routing.errors.credentialTestNeedsSource"),
          locale,
        ),
      );
    } finally {
      setTestingCredential(null);
    }
  };
  const connectionBusy =
    loading ||
    refreshing ||
    connecting ||
    savingCredential ||
    testingCredential !== null ||
    credentialForm !== null;
  if (
    !error &&
    !integrations.length &&
    !externalConnectorsEnabled &&
    !notionOAuthEnabled
  )
    return null;
  return (
    <section
      className={`panel data-connections ${styles.services}`}
      aria-labelledby="data-connections-title"
      dir={direction}
    >
      <div className="panel-heading">
        <div>
          <h2 id="data-connections-title">{t("routing.integrations.title")}</h2>
        </div>
        <div className="data-connections-actions">
          {!canWrite ? (
            <span className="tag">{t("automation.common.readOnly")}</span>
          ) : null}
          <button
            type="button"
            className="button secondary small"
            disabled={connectionBusy}
            onClick={() => void refresh()}
          >
            {t(
              refreshing
                ? "routing.integrations.refreshing"
                : "routing.integrations.refresh",
            )}
          </button>
          {canWrite && notionOAuthEnabled ? (
            <button
              type="button"
              className="button secondary small"
              disabled={connectionBusy}
              onClick={() => void connectNotion()}
            >
              {t(
                connecting
                  ? "routing.integrations.connecting"
                  : "routing.integrations.connectNotion",
              )}
            </button>
          ) : null}
          {canWrite && externalConnectorsEnabled ? (
            <button
              type="button"
              className="button secondary small"
              disabled={connectionBusy}
              onClick={() => newCredential("ZOHO")}
            >
              {t("routing.integrations.addZoho")}
            </button>
          ) : null}
          {canWrite && externalConnectorsEnabled ? (
            <button
              type="button"
              className="button secondary small"
              disabled={connectionBusy}
              onClick={() => newCredential("HTTP_JSON")}
            >
              {t("routing.integrations.addHttps")}
            </button>
          ) : null}
        </div>
      </div>
      {error ? (
        <div
          className="settings-feedback error data-connections-feedback"
          role="alert"
        >
          <span>!</span>
          <p>{error.message}</p>
          {error.code === "REAUTHENTICATION_REQUIRED" ? (
            <a
              className="button small secondary"
              href={`/auth/login?step_up=privileged&return_to=${encodeURIComponent("/app?view=connections")}`}
            >
              {t("routing.integrations.reauthenticate")}
            </a>
          ) : null}
          <button
            type="button"
            className="button small"
            onClick={() => void refresh()}
          >
            {t("automation.common.reload")}
          </button>
        </div>
      ) : null}
      {notice ? (
        <div
          className="settings-feedback success data-connections-feedback"
          role="status"
        >
          <span>✓</span>
          <p>{notice}</p>
        </div>
      ) : null}
      {credentialForm ? (
        <form
          className="data-credential-form"
          onSubmit={(event) => void saveCredential(event)}
        >
          <div>
            <h3>
              {t(
                credentialForm.integrationId
                  ? "routing.integrations.updateCredentialTitle"
                  : "routing.integrations.addCredentialTitle",
                { provider: sourceKindLabel(credentialForm.provider, t) },
              )}
            </h3>
            <p>{t("routing.integrations.credentialHelp")}</p>
          </div>
          <div className="routing-editor-grid">
            <label htmlFor="routing-credential-name">
              {t("routing.integrations.connectionName")}
              <input
                id="routing-credential-name"
                required
                maxLength={160}
                autoComplete="organization"
                value={credentialForm.displayName}
                onChange={(event) =>
                  setCredentialForm({
                    ...credentialForm,
                    displayName: event.target.value,
                  })
                }
              />
            </label>
            {credentialForm.provider === "HTTP_JSON" ? (
              <label htmlFor="routing-credential-auth">
                {t("routing.integrations.authentication")}
                <select
                  id="routing-credential-auth"
                  value={credentialForm.authScheme}
                  onChange={(event) =>
                    setCredentialForm({
                      ...credentialForm,
                      authScheme: event.target.value as "BEARER" | "HMAC",
                    })
                  }
                >
                  <option value="BEARER">
                    {t("routing.integrations.bearer")}
                  </option>
                  <option value="HMAC">{t("routing.integrations.hmac")}</option>
                </select>
              </label>
            ) : null}
            <label htmlFor="routing-credential-value">
              {credentialForm.authScheme === "HMAC"
                ? t("routing.integrations.signingSecret")
                : t("routing.integrations.accessToken")}
              <input
                id="routing-credential-value"
                required
                minLength={16}
                maxLength={4096}
                type="password"
                autoComplete="new-password"
                aria-describedby="routing-credential-help"
                value={credentialForm.credential}
                onChange={(event) =>
                  setCredentialForm({
                    ...credentialForm,
                    credential: event.target.value,
                  })
                }
              />
              <small id="routing-credential-help">
                {t("routing.integrations.writeOnlyHelp")}
              </small>
            </label>
          </div>
          <div className="bot-form-actions">
            <button
              type="button"
              className="button secondary"
              disabled={savingCredential}
              {...busyButton(savingCredential)}
              onClick={() => setCredentialForm(null)}
            >
              {t("automation.common.cancel")}
            </button>
            <button
              type="submit"
              className="button primary"
              disabled={savingCredential}
              {...busyButton(savingCredential)}
            >
              {t(
                savingCredential
                  ? "routing.integrations.savingCredential"
                  : "routing.integrations.saveCredential",
              )}
            </button>
          </div>
        </form>
      ) : null}
      {loading && !integrations.length ? (
        <div className="data-connections-loading" role="status">
          {t("routing.integrations.loading")}
        </div>
      ) : integrations.length ? (
        <ul className="data-connection-list">
          {integrations.map((integration) => {
            const connected = integration.state === "CONNECTED";
            const credentialProvider = integration.provider !== "NOTION";
            const recoveryKey = credentialProvider
              ? !canWrite
                ? "routing.integrations.recoveryCredentialReadOnly"
                : !externalConnectorsEnabled
                  ? "routing.integrations.recoveryUnavailable"
                  : integration.state === "CONNECTING"
                    ? "routing.integrations.recoveryCredentialConnecting"
                    : "routing.integrations.recoveryCredentialAttention"
              : !canWrite
                ? "routing.integrations.recoveryReadOnly"
                : !notionOAuthEnabled
                  ? "routing.integrations.recoveryUnavailable"
                  : integration.state === "CONNECTING"
                    ? "routing.integrations.recoveryConnecting"
                    : integration.state === "REVOKED"
                      ? "routing.integrations.recoveryRevoked"
                      : "routing.integrations.recoveryAttention";
            return (
              <li
                key={integration.id}
                className={connected ? "" : "needs-recovery"}
              >
                <header>
                  <IconTile
                    filled
                    hue={connected ? "teal" : "amber"}
                    icon={
                      integration.provider === "NOTION"
                        ? "file"
                        : integration.provider === "ZOHO"
                          ? "box"
                          : "link"
                    }
                  />
                  <span>
                    <b>
                      <bdi>{integration.display_name}</bdi>
                    </b>
                    <small>
                      {t(
                        credentialProvider
                          ? "routing.integrations.connectedService"
                          : "routing.integrations.connectedWorkspace",
                        { provider: sourceKindLabel(integration.provider, t) },
                      )}
                    </small>
                  </span>
                  <State value={integration.state} />
                </header>
                {connected && credentialProvider ? (
                  <div className="data-connection-verification">
                    <p>
                      {integration.source_id
                        ? t("routing.integrations.testReady")
                        : t("routing.integrations.testNeedsSource")}
                    </p>
                    {integration.latest_test_state ? (
                      <span>
                        {t("routing.integrations.lastTest")}{" "}
                        <State value={integration.latest_test_state} />
                      </span>
                    ) : null}
                    {canWrite ? (
                      <div>
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={connectionBusy}
                          onClick={() => editCredential(integration)}
                        >
                          {t("routing.integrations.updateCredential")}
                        </button>
                        <button
                          type="button"
                          className="button secondary small"
                          disabled={connectionBusy || !integration.source_id}
                          onClick={() => void testCredential(integration)}
                        >
                          {testingCredential === integration.id
                            ? t("routing.integrations.testing")
                            : t("routing.integrations.test")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {!connected ? (
                  <div className="data-connection-recovery">
                    <p>{t(recoveryKey)}</p>
                    {canWrite &&
                    (integration.provider === "NOTION"
                      ? notionOAuthEnabled
                      : externalConnectorsEnabled) ? (
                      <button
                        type="button"
                        className="button secondary small"
                        disabled={connectionBusy}
                        aria-label={t("routing.integrations.reconnectNamed", {
                          name: integration.display_name,
                        })}
                        onClick={() =>
                          integration.provider === "NOTION"
                            ? void connectNotion(String(integration.id))
                            : editCredential(integration)
                        }
                      >
                        {t("routing.integrations.reconnect")}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : error ? null : (
        <EmptyNote
          icon="link"
          title={
            !canWrite
              ? t("routing.integrations.emptyReadOnly")
              : notionOAuthEnabled || externalConnectorsEnabled
                ? t("routing.integrations.emptyTitle")
                : t("routing.integrations.unavailable")
          }
        />
      )}
    </section>
  );
}

function readPendingDataConnection() {
  try {
    return window.sessionStorage.getItem(pendingDataConnectionKey);
  } catch {
    return null;
  }
}
function rememberPendingDataConnection(integrationId: string) {
  try {
    window.sessionStorage.setItem(pendingDataConnectionKey, integrationId);
  } catch {
    /* The callback will remain unconfirmed if session storage is unavailable. */
  }
}
function forgetPendingDataConnection() {
  try {
    window.sessionStorage.removeItem(pendingDataConnectionKey);
  } catch {
    /* Storage can be unavailable in hardened browser contexts. */
  }
}
