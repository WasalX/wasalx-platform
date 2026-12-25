"use client";

import type { ReactNode } from "react";
import { formatNumber } from "../../lib/i18n/format";
import { Card, SectionHead, Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import {
  nodeDescription,
  nodeTitle,
  workflowStepLabel,
} from "./editor/flow-model";
import { comparisonSettingValue, flowDefinition } from "./bot-text";
import { State, isolate, type Row, type SupportTeam } from "./shared";
import styles from "./bots.module.css";
import {
  directMessageCapabilities,
  type BotFlowDefinition,
} from "../../packages/core/src/bot-flow";

/** The saved steps of one version, with the preview beside them. */
export function BotSteps({
  canWrite,
  preview,
  row,
  supportTeams,
}: {
  canWrite: boolean;
  preview: (definition: BotFlowDefinition) => ReactNode;
  row: Row;
  supportTeams: SupportTeam[];
}) {
  const { locale, t } = useI18n();
  const definition = flowDefinition(row.definition);
  if (!definition)
    return (
      <div className="settings-feedback error" role="alert">
        <span>!</span>
        <p>{t("bot.flow.invalid")}</p>
      </div>
    );
  return (
    <div className={`bot-flow-detail ${styles.columns} ${styles.wide}`}>
      <Card>
        <SectionHead
          action={<State value={row.state} />}
          title={t("botList.version.number", {
            version: formatNumber(Number(row.version), locale),
          })}
        />
        <ol className={`bot-steps ${styles.rows}`}>
          {definition.nodes.map((node, index) => (
            <li key={node.id}>
              <Tag hue="violet">{formatNumber(index + 1, locale)}</Tag>
              <span className={styles.rowText}>
                <b>{nodeTitle(node.type, t)}</b>
                <small>
                  {nodeDescription(
                    node,
                    locale,
                    t,
                    supportTeams,
                    definition.nodes,
                  )}
                </small>
              </span>
            </li>
          ))}
        </ol>
        {canWrite ? (
          <details className="routing-raw">
            <summary>{t("bot.flow.schema.title")}</summary>
            <pre dir="ltr" aria-label={t("bot.flow.schema.label")}>
              <code>{JSON.stringify(definition, null, 2)}</code>
            </pre>
          </details>
        ) : null}
      </Card>
      <Card flush>{preview(definition)}</Card>
    </div>
  );
}

/** What the chosen version does around a handover, and the words that start it. */
export function BotRules({
  action,
  assignments,
  connections,
  row,
}: {
  action?: ReactNode;
  assignments: Row[];
  connections: Row[];
  row: Row;
}) {
  const { locale, t } = useI18n();
  const definition = flowDefinition(row.definition);
  if (!definition) return null;
  const policy = definition.keepOpenPolicy;
  const assignedConnectionIds = new Set(
    assignments
      .filter(
        (assignment) =>
          assignment.state === "ACTIVE" &&
          String(assignment.flow_family_id) === String(row.family_id),
      )
      .map((assignment) => String(assignment.connection_id)),
  );
  const providers = [
    ...new Set(
      connections
        .filter(
          (connection) =>
            connection.state === "WORKING" &&
            assignedConnectionIds.has(String(connection.id)),
        )
        .map((connection) => String(connection.provider).toLowerCase())
        .filter((value) => value === "waha" || value === "meta"),
    ),
  ] as Array<"waha" | "meta">;
  return (
    <>
      <Card>
        <SectionHead action={action} title={t("botList.handover.title")} />
        <dl className={styles.facts}>
          <div>
            <dt>{t("botList.handover.return")}</dt>
            <dd>
              {!policy
                ? t("bot.keepOpen.existing")
                : policy.humanReplyPauseMinutes === null
                  ? t("botList.state.off")
                  : t("botList.handover.returnAfter", {
                      minutes: formatNumber(
                        policy.humanReplyPauseMinutes,
                        locale,
                      ),
                    })}
            </dd>
          </div>
          {policy
            ? (["mainMenu", "customerResolution"] as const).map((field) => (
                <div key={field}>
                  <dt>{t(`botList.handover.${field}`)}</dt>
                  <dd>
                    {t(
                      policy[field] ? "botList.state.on" : "botList.state.off",
                    )}
                  </dd>
                </div>
              ))
            : null}
          {(["welcomeResendMinutes", "mainMenuNodeId"] as const).map(
            (field) => (
              <div key={field}>
                <dt>{t(`bot.comparison.setting.${field}`)}</dt>
                <dd>
                  {comparisonSettingValue(field, "", definition, locale, t)}
                </dd>
              </div>
            ),
          )}
          {providers.map((provider) => {
            const capability = directMessageCapabilities(provider);
            return (
              <div key={provider}>
                <dt>
                  {t(
                    provider === "waha"
                      ? "bot.flow.linked"
                      : "bot.flow.official",
                  )}
                </dt>
                <dd>
                  {t("bot.flow.capability", {
                    choices: t(
                      capability.choices === "NUMBERED_TEXT"
                        ? "bot.flow.numberedText"
                        : "bot.flow.buttons",
                    ),
                    forms: t(
                      capability.metaFlows
                        ? "bot.flow.formsAvailable"
                        : "bot.flow.formsUnavailable",
                    ),
                    templates: t(
                      capability.templates
                        ? "bot.flow.templatesAvailable"
                        : "bot.flow.templatesUnavailable",
                    ),
                  })}
                </dd>
              </div>
            );
          })}
        </dl>
      </Card>
      <Card>
        <SectionHead title={t("botList.words.title")} />
        {definition.entryCommands?.length ? (
          <dl className={styles.facts}>
            {definition.entryCommands.map((entry) => (
              <div key={entry.aliases.join("\n")}>
                <dt className={styles.tags}>
                  {entry.aliases.map((alias) => (
                    <Tag hue="violet" icon="message" key={alias}>
                      {alias}
                    </Tag>
                  ))}
                </dt>
                <dd>
                  {isolate(
                    workflowStepLabel(
                      entry.target,
                      definition,
                      "start",
                      locale,
                      t,
                    ),
                  )}
                  {entry.enabled ? null : <Tag>{t("bot.entry.disabled")}</Tag>}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className={styles.blocker}>{t("bot.entry.none")}</p>
        )}
      </Card>
    </>
  );
}
