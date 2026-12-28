"use client";
import { busyButton } from "../design-system/primitives";

import { useRef, useState } from "react";
import { flushSync } from "react-dom";
import { boundedTextProblem } from "../../packages/core/src/operator-field-rules.ts";
import { formatNumber } from "../../lib/i18n/format";
import { Card, EmptyNote, IconTile, SectionHead } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import { State, type Row, type SupportTeam } from "./shared";
import styles from "./bots.module.css";

/** Every number a bot answers, or only one bot's numbers when `family` is given. */
export function BotNumbers({
  family,
  rows,
  flows,
  connections,
  canWrite,
  saving,
  mutate,
  supportTeams,
  confirmState,
  error,
}: {
  family?: string;
  rows: Row[];
  flows: Row[];
  connections: Row[];
  canWrite: boolean;
  saving: boolean;
  error: string | null;
  mutate: (
    url: string,
    body: unknown,
    success: string,
    idempotent?: boolean,
  ) => Promise<boolean>;
  supportTeams: SupportTeam[];
  confirmState: (row: Row) => void;
}) {
  const { locale, t } = useI18n();
  const activeFamilies = flows.filter(
    (flow) =>
      flow.state === "ACTIVE" && (!family || String(flow.family_id) === family),
  );
  const assignedConnectionIds = new Set(
    rows
      .filter((row) => row.state === "ACTIVE")
      .map((row) => String(row.connection_id)),
  );
  const availableConnections = connections.filter(
    (connection) =>
      connection.state === "WORKING" &&
      !assignedConnectionIds.has(String(connection.id)),
  );
  const [connectionId, setConnectionId] = useState(
    String(availableConnections[0]?.id ?? ""),
  );
  const [familyId, setFamilyId] = useState(
    String(activeFamilies[0]?.family_id ?? ""),
  );
  const [zammadGroupId, setZammadGroupId] = useState("");
  const [attributionTarget, setAttributionTarget] = useState<Row | null>(null);
  const [agentPrefix, setAgentPrefix] = useState("");
  // Save stays enabled; an empty label shows its catalogue error and takes focus (WCAG 3.3.1).
  const [showPrefixError, setShowPrefixError] = useState(false);
  const agentPrefixInput = useRef<HTMLInputElement>(null);
  // The control API's own rule (operator-field-rules) for the trimmed label it receives.
  const prefixProblem = boundedTextProblem(agentPrefix.trim(), 80);
  const prefixMessage =
    prefixProblem === "required"
      ? t("bot.assignments.attribution.prefixRequired")
      : prefixProblem === "long"
        ? t("common.forms.tooLong", { max: formatNumber(80, locale) })
        : prefixProblem === "control"
          ? t("common.forms.controlCharacters")
          : null;
  const prefixError = showPrefixError ? prefixMessage : null;
  const [agentIdentityPlacement, setAgentIdentityPlacement] = useState<
    "HEADER" | "FOOTER" | "OFF"
  >("HEADER");
  const selectedSupportTeamId = zammadGroupId || supportTeams[0]?.id || "";
  const fallbackConnectionId = String(availableConnections[0]?.id ?? "");
  const selectedConnectionId = availableConnections.some(
    (connection) => String(connection.id) === connectionId,
  )
    ? connectionId
    : fallbackConnectionId;
  const fallbackFamilyId = String(activeFamilies[0]?.family_id ?? "");
  const selectedFamilyId = activeFamilies.some(
    (flow) => String(flow.family_id) === familyId,
  )
    ? familyId
    : fallbackFamilyId;
  const assignmentBlocker = !availableConnections.length
    ? t("bot.assignments.noConnection")
    : !activeFamilies.length
      ? t("bot.assignments.noActiveFlow")
      : !supportTeams.length
        ? t("bot.assignments.noSupportTeam")
        : null;
  const visibleRows = family
    ? rows.filter((row) => String(row.flow_family_id) === family)
    : rows;
  return (
    <>
      <Card>
        <SectionHead title={t("bot.assignments.title")} />
        {visibleRows.length ? (
          <ul className={`bot-number-list ${styles.rows}`}>
            {visibleRows.map((row) => {
              const on = row.state === "ACTIVE";
              const name = String(row.connection_name);
              return (
                <li className={styles.switchRow} key={String(row.id)}>
                  <IconTile hue={on ? "teal" : "gray"} icon="phone" />
                  <span className={styles.rowText}>
                    <b>{name}</b>
                    <small>
                      {family ? null : (
                        <>
                          <bdi>{String(row.flow_name)}</bdi>{" "}
                          {t("bot.versionShort", {
                            version: formatNumber(Number(row.version), locale),
                          })}{" "}
                          ·{" "}
                        </>
                      )}
                      {t("bot.assignments.teamNamed", {
                        team:
                          supportTeams.find(
                            (team) => team.id === String(row.zammad_group_id),
                          )?.name ?? t("bot.assignments.teamUnavailable"),
                      })}
                    </small>
                  </span>
                  <span className={styles.rowEnd}>
                    {row.connection_state === "WORKING" ? null : (
                      <State value={row.connection_state} />
                    )}
                    {canWrite ? (
                      <button
                        className="button secondary small"
                        disabled={saving}
                        {...busyButton(saving)}
                        onClick={() => {
                          setAttributionTarget(row);
                          setShowPrefixError(false);
                          setAgentPrefix(String(row.agent_prefix ?? "Agent:"));
                          setAgentIdentityPlacement(
                            row.agent_identity_placement === "FOOTER" ||
                              row.agent_identity_placement === "OFF"
                              ? row.agent_identity_placement
                              : "HEADER",
                          );
                        }}
                        type="button"
                      >
                        {t("bot.assignments.attribution.configure")}
                      </button>
                    ) : null}
                    {canWrite ? (
                      <button
                        aria-checked={on}
                        aria-label={t("botList.number.answers", { name })}
                        className={`switch ${styles.switch}`}
                        disabled={saving}
                        {...busyButton(saving)}
                        onClick={() => confirmState(row)}
                        role="switch"
                        type="button"
                      />
                    ) : (
                      <State value={row.state} />
                    )}
                  </span>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyNote icon="phone" title={t("bot.assignments.emptyTitle")} />
        )}
      </Card>
      {canWrite ? (
        <Card>
          <SectionHead title={t("bot.assignments.formTitle")} />
          <form
            className={styles.form}
            onSubmit={(event) => {
              event.preventDefault();
              void mutate(
                "/api/bot-flows/assignments",
                {
                  connectionId: selectedConnectionId,
                  familyId: selectedFamilyId,
                  zammadGroupId: selectedSupportTeamId,
                },
                t("bot.assignments.notice"),
                true,
              );
            }}
          >
            {assignmentBlocker ? (
              <p
                id="bot-assignment-blocker"
                className={styles.blocker}
                role="status"
              >
                {assignmentBlocker}
              </p>
            ) : null}
            <label htmlFor="bot-assignment-connection">
              {t("bot.assignments.connection")}
              <select
                id="bot-assignment-connection"
                required
                value={selectedConnectionId}
                aria-describedby={
                  assignmentBlocker ? "bot-assignment-blocker" : undefined
                }
                onChange={(event) => setConnectionId(event.target.value)}
              >
                <option value="" disabled>
                  {t("bot.assignments.connection")}
                </option>
                {availableConnections.map((connection) => (
                  <option
                    key={String(connection.id)}
                    value={String(connection.id)}
                  >
                    {String(connection.name)}
                  </option>
                ))}
              </select>
            </label>
            {family ? null : (
              <label htmlFor="bot-assignment-flow">
                {t("bot.assignments.flow")}
                <select
                  id="bot-assignment-flow"
                  required
                  value={selectedFamilyId}
                  aria-describedby={
                    assignmentBlocker ? "bot-assignment-blocker" : undefined
                  }
                  onChange={(event) => setFamilyId(event.target.value)}
                >
                  {activeFamilies.map((flow) => (
                    <option
                      key={String(flow.family_id)}
                      value={String(flow.family_id)}
                    >
                      {String(flow.name)} ·{" "}
                      {t("bot.versionShort", {
                        version: formatNumber(Number(flow.version), locale),
                      })}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label htmlFor="bot-assignment-zammad">
              {t("bot.assignments.teamReference")}
              <select
                id="bot-assignment-zammad"
                required
                value={selectedSupportTeamId}
                aria-describedby={
                  assignmentBlocker ? "bot-assignment-blocker" : undefined
                }
                onChange={(event) => setZammadGroupId(event.target.value)}
              >
                <option value="" disabled>
                  {t("bot.assignments.selectTeam")}
                </option>
                {supportTeams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
              </select>
            </label>
            <span className={styles.submit}>
              <button
                className="button primary small"
                disabled={
                  saving ||
                  Boolean(assignmentBlocker) ||
                  !selectedConnectionId ||
                  !selectedFamilyId ||
                  !selectedSupportTeamId
                }
              >
                {t(
                  saving
                    ? "bot.assignments.assigning"
                    : "bot.assignments.confirm",
                )}
              </button>
            </span>
          </form>
        </Card>
      ) : null}
      {attributionTarget ? (
        <ModalDialog
          close={() => setAttributionTarget(null)}
          className="modal-backdrop"
          aria-labelledby="bot-assignment-attribution-title"
        >
          <form
            className="modal bot-confirm bot-attribution-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (prefixMessage) {
                flushSync(() => setShowPrefixError(true));
                agentPrefixInput.current?.focus();
                return;
              }
              void mutate(
                `/api/bot-flows/assignments/${encodeURIComponent(String(attributionTarget.id))}/attribution`,
                {
                  agentPrefix: agentPrefix.trim(),
                  agentIdentityPlacement,
                  expectedRevision: Number(attributionTarget.revision),
                },
                t("bot.assignments.attribution.notice"),
                true,
              ).then((saved) => {
                if (saved) setAttributionTarget(null);
              });
            }}
          >
            <div>
              <h2 id="bot-assignment-attribution-title">
                {t("bot.assignments.attribution.title", {
                  name: String(attributionTarget.connection_name),
                })}
              </h2>
              {error ? (
                <p className="bot-inline-error" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
            <label htmlFor="bot-assignment-agent-prefix">
              <span id="bot-assignment-agent-prefix-label">
                {t("bot.assignments.attribution.prefix")}{" "}
                <small aria-hidden="true">{t("common.forms.required")}</small>
              </span>
              <input
                ref={agentPrefixInput}
                id="bot-assignment-agent-prefix"
                required
                maxLength={80}
                value={agentPrefix}
                onChange={(event) => setAgentPrefix(event.target.value)}
                aria-labelledby="bot-assignment-agent-prefix-label"
                aria-invalid={Boolean(prefixError) || undefined}
                aria-describedby={
                  prefixError
                    ? "bot-assignment-agent-prefix-error bot-assignment-agent-prefix-help"
                    : "bot-assignment-agent-prefix-help"
                }
              />
              {prefixError ? (
                <small
                  id="bot-assignment-agent-prefix-error"
                  className="field-error"
                >
                  {prefixError}
                </small>
              ) : null}
              <small id="bot-assignment-agent-prefix-help">
                {t("bot.assignments.attribution.prefixHelp")}
              </small>
            </label>
            <label htmlFor="bot-assignment-agent-placement">
              {t("bot.assignments.attribution.placement")}
              <select
                id="bot-assignment-agent-placement"
                value={agentIdentityPlacement}
                onChange={(event) =>
                  setAgentIdentityPlacement(
                    event.target.value as "HEADER" | "FOOTER" | "OFF",
                  )
                }
              >
                <option value="HEADER">
                  {t("bot.assignments.attribution.header")}
                </option>
                <option value="FOOTER">
                  {t("bot.assignments.attribution.footer")}
                </option>
                <option value="OFF">
                  {t("bot.assignments.attribution.off")}
                </option>
              </select>
            </label>
            <p className="bot-attribution-preview">
              <small>{t("bot.assignments.attribution.preview")}</small>
              <bdi>
                {agentIdentityPlacement === "OFF"
                  ? t("bot.assignments.attribution.previewOff")
                  : agentIdentityPlacement === "HEADER"
                    ? `${agentPrefix.trim()} ${t("bot.assignments.attribution.agentExample")}\n${t("bot.assignments.attribution.messageExample")}`
                    : `${t("bot.assignments.attribution.messageExample")}\n${agentPrefix.trim()} ${t("bot.assignments.attribution.agentExample")}`}
              </bdi>
            </p>
            <div className="modal-actions">
              <button
                type="button"
                className="button secondary"
                disabled={saving}
                {...busyButton(saving)}
                onClick={() => setAttributionTarget(null)}
              >
                {t("automation.common.cancel")}
              </button>
              <button className="button primary" disabled={saving}>
                {t(
                  saving
                    ? "bot.assignments.attribution.saving"
                    : "bot.assignments.attribution.save",
                )}
              </button>
            </div>
          </form>
        </ModalDialog>
      ) : null}
    </>
  );
}
