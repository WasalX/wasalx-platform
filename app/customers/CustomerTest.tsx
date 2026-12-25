"use client";

import { useEffect, useRef, useState } from "react";
import {
  createLatestRequestFence,
  operatorResponseFailure,
} from "../../lib/operator-ui";
import type { ClientRoutingDefinition } from "../../packages/core/src/client-routing";
import { useI18n } from "../I18nProvider";
import {
  groupLabel,
  isAbortError,
  matcherKindLabel,
  message,
  type RoutingCatalog,
  type Row,
} from "./shared";
import styles from "./customers.module.css";

export function RoutingSimulator({
  versionId,
  connections,
  clients,
  catalog,
  mutationHeaders,
}: {
  versionId: string;
  connections: Row[];
  clients: ClientRoutingDefinition["clients"];
  catalog: RoutingCatalog;
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Row | null>(null);
  const requestFence = useRef(createLatestRequestFence());
  const activeRequest = useRef<AbortController | null>(null);
  useEffect(() => () => activeRequest.current?.abort(), []);
  const simulate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const request = requestFence.current.begin();
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const data = new FormData(event.currentTarget);
      const match = Object.fromEntries(
        [...data.entries()]
          .filter(([, value]) => String(value).trim())
          .map(([key, value]) => [key, String(value).trim()]),
      );
      const response = await fetch("/api/client-routing/simulate", {
        method: "POST",
        headers: mutationHeaders,
        body: JSON.stringify({ versionId, match }),
        signal: controller.signal,
      });
      if (!response.ok)
        throw await operatorResponseFailure(
          response,
          t("automation.common.requestFailed", { status: response.status }),
        );
      const value = (await response.json()) as Row;
      if (requestFence.current.isCurrent(request)) setResult(value);
    } catch (problem) {
      if (requestFence.current.isCurrent(request) && !isAbortError(problem)) {
        setError(message(problem, t("routing.errors.simulate"), locale));
      }
    } finally {
      if (requestFence.current.isCurrent(request)) {
        activeRequest.current = null;
        setBusy(false);
      }
    }
  };
  const invalidateSimulation = () => {
    requestFence.current.invalidate();
    activeRequest.current?.abort();
    activeRequest.current = null;
    setBusy(false);
    setResult(null);
  };
  return (
    <form
      className={`routing-simulator ${styles.test}`}
      onSubmit={(event) => void simulate(event)}
      onChange={invalidateSimulation}
    >
      <div className={styles.head}>
        <h3>{t("routing.simulator.title")}</h3>
        <button type="submit" className="button primary small" disabled={busy}>
          {t(busy ? "routing.simulator.testing" : "routing.simulator.test")}
        </button>
      </div>
      <div className="routing-simulator-fields">
        <label>
          {t("routing.simulator.entryGroup")}
          <select name="entryGroupId" defaultValue="" required>
            <option value="">{t("routing.simulator.notSpecified")}</option>
            {catalog.groups
              .filter((group) => group.active)
              .map((group) => (
                <option key={group.id} value={group.id}>
                  {group.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          {t("routing.simulator.email")}
          <input
            name="email"
            type="email"
            autoComplete="off"
            dir="ltr"
            placeholder={t("routing.simulator.emailExample")}
          />
        </label>
        <label>
          {t("routing.simulator.identifier")}
          <input
            name="identifier"
            autoComplete="off"
            dir="ltr"
            placeholder={t("routing.simulator.identifierExample")}
          />
        </label>
        <label>
          {t("routing.simulator.namespace")}
          <input
            name="identifierNamespace"
            autoComplete="off"
            dir="ltr"
            placeholder={t("routing.simulator.namespaceExample")}
          />
        </label>
        <label>
          {t("routing.simulator.group")}
          <input
            name="whatsappGroupId"
            autoComplete="off"
            placeholder={t("routing.simulator.groupExample")}
            dir="ltr"
          />
        </label>
        <label>
          {t("routing.simulator.connection")}
          <select name="connectionId" defaultValue="">
            <option value="">{t("routing.simulator.notSpecified")}</option>
            {connections
              .filter((connection) =>
                /^[0-9a-f-]{36}$/iu.test(String(connection.id)),
              )
              .map((connection) => (
                <option
                  key={String(connection.id)}
                  value={String(connection.id)}
                >
                  {String(connection.name)}
                </option>
              ))}
          </select>
        </label>
      </div>
      {error ? (
        <p className="bot-inline-error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <div
          className={`routing-result ${result.status === "CONFLICT" ? "conflict" : ""}`}
          role="status"
        >
          <b>
            {result.status === "MATCHED"
              ? t("routing.simulator.matched", {
                  client: String((result.client as Row)?.name),
                })
              : result.status === "CONFLICT"
                ? t("routing.simulator.conflict")
                : result.status === "DEPARTMENT"
                  ? t("routing.simulator.department")
                  : t("routing.simulator.fallback")}
          </b>
          <span>
            {result.status === "MATCHED"
              ? t("routing.simulator.matchedBy", {
                  matcher: matcherKindLabel(String(result.matchedBy), t),
                  team: groupLabel(
                    catalog,
                    String((result.client as Row)?.zammadGroupId),
                    t,
                  ),
                })
              : result.status === "FALLBACK"
                ? t("routing.simulator.noWinner")
                : result.status === "DEPARTMENT"
                  ? t("routing.simulator.departmentBody")
                  : t("routing.simulator.reviewNames", {
                      clients: (result.competingClientIds as string[])
                        .map(
                          (id) =>
                            clients.find((client) => client.id === id)?.name ??
                            t("routing.clients.unknownClient"),
                        )
                        .join(", "),
                    })}
          </span>
        </div>
      ) : null}
    </form>
  );
}
