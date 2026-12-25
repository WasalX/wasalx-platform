"use client";

import { useId, type FormEvent, type ReactNode } from "react";
import {
  ticketEvents,
  type TicketEvent,
} from "../../packages/core/src/ticket-event-flow.ts";
import { formatList, formatNumber } from "../../lib/i18n/format.ts";
import { Button } from "../design-system/primitives.tsx";
import { useI18n } from "../I18nProvider.tsx";
import styles from "./EventRules.module.css";
import { RuleCard } from "./RuleCard.tsx";

export type Row = Record<string, unknown>;
export type Binding = {
  id: string;
  whatsapp_group_id: string | null;
  event: TicketEvent;
  mode: "CUSTOM" | "OFF" | "INHERIT";
  flow_version_id: string | null;
  revision: number | string;
};
export type Configuration = {
  bindings: Binding[];
  groups: { id: string; display_name: string; provider: "WAHA" | "META" }[];
  members: { id: string; display_name: string; role: string }[];
};
export type BindingDraft = {
  groupId: string | null;
  event: TicketEvent;
  mode: Binding["mode"];
  flowVersionId: string | null;
  expectedRevision: number;
};

const familyOf = (rows: readonly Row[], versionId: string | null) =>
  rows.find((row) => String(row.flow_version_id) === versionId)?.family_id;

/** Where one rule runs. `known` is false while a version it may run in is not loaded yet. */
export function ruleUse(
  configuration: Configuration,
  rows: readonly Row[],
  event: TicketEvent,
  familyId: string,
) {
  const bindings = configuration.bindings.filter(
    (binding) => binding.event === event,
  );
  const runs = (binding: Binding | undefined) =>
    binding?.mode === "CUSTOM" &&
    String(familyOf(rows, binding.flow_version_id)) === familyId;
  const everywhere = runs(
    bindings.find((binding) => binding.whatsapp_group_id === null),
  );
  const named = (binding: Binding) =>
    configuration.groups.find((group) => group.id === binding.whatsapp_group_id)
      ?.display_name;
  const own = bindings.filter(
    (binding) =>
      binding.whatsapp_group_id !== null && binding.mode !== "INHERIT",
  );
  const names = (list: Binding[]) =>
    list.map(named).filter((name) => name !== undefined);
  return {
    everywhere,
    groups: names(own.filter(runs)),
    except: names(own.filter((binding) => !runs(binding))),
    known: bindings.every(
      (binding) =>
        binding.mode !== "CUSTOM" ||
        familyOf(rows, binding.flow_version_id) !== undefined,
    ),
  };
}

export function RuleGroups({
  binding,
  canWrite,
  configuration,
  configurationError,
  dirty,
  event,
  familyId,
  groupId,
  moreVersions,
  onCancel,
  onChange,
  onEvent,
  onGroup,
  onOpen,
  onReload,
  onSave,
  open,
  rows,
  saving,
  shownVersionId,
}: {
  binding: BindingDraft;
  canWrite: boolean;
  configuration: Configuration | null;
  configurationError: boolean;
  dirty: boolean;
  event: TicketEvent;
  /** The open rule. Without it the card covers every event. */
  familyId?: string;
  groupId: string;
  moreVersions: boolean;
  onCancel: () => void;
  onChange: (binding: BindingDraft) => void;
  onEvent: (event: TicketEvent) => void;
  onGroup: (groupId: string) => void;
  onOpen: () => void;
  onReload: () => void;
  onSave: (event: FormEvent) => void;
  open: boolean;
  rows: readonly Row[];
  saving: boolean;
  shownVersionId?: string;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const saved = configuration?.bindings.find(
    (item) =>
      item.event === event && item.whatsapp_group_id === (groupId || null),
  );
  const defaults = configuration?.bindings.find(
    (item) => item.event === event && item.whatsapp_group_id === null,
  );
  // No binding preserves existing group behavior; absence is not an explicit OFF choice.
  const effective =
    saved?.mode === "INHERIT" || (!saved && groupId) ? defaults : saved;
  const untouched = !groupId && !saved && !dirty;
  const choices = rows.filter(
    (row) =>
      row.event === event &&
      (row.state === "ACTIVE" || row.state === "RETIRED"),
  );
  const named = (versionId: string | null | undefined) => {
    const row = rows.find((item) => String(item.flow_version_id) === versionId);
    return row
      ? t("eventRules.versionOf", {
          name: String(row.name),
          version: formatNumber(Number(row.version), locale),
        })
      : t("eventRules.groups.currentVersion");
  };
  const describe = (item: Binding | undefined) =>
    !item
      ? t("eventRules.groups.legacy")
      : item.mode === "CUSTOM"
        ? named(item.flow_version_id)
        : t("eventRules.groups.nothing");
  const facts: { label: string; value: ReactNode }[] = [];
  if (configuration && familyId) {
    const use = ruleUse(configuration, rows, event, familyId);
    facts.push({
      label: t("eventRules.groups.usedIn"),
      value: use.everywhere
        ? t("eventRules.groups.all")
        : use.groups.length
          ? formatList(use.groups, locale)
          : t(
              use.known
                ? "eventRules.groups.none"
                : "eventRules.groups.unknown",
            ),
    });
    if (use.everywhere && use.except.length)
      facts.push({
        label: t("eventRules.groups.except"),
        value: formatList(use.except, locale),
      });
    if (use.everywhere)
      facts.push({
        label: t("eventRules.groups.version"),
        value: describe(defaults),
      });
  } else if (configuration)
    for (const value of ticketEvents)
      facts.push({
        label: t(`eventRules.event.${value}`),
        value: describe(
          configuration.bindings.find(
            (item) => item.event === value && item.whatsapp_group_id === null,
          ),
        ),
      });
  return (
    <RuleCard
      action={
        configuration && !open ? (
          <Button onClick={onOpen}>
            {t(
              canWrite ? "eventRules.groups.change" : "eventRules.groups.view",
            )}
          </Button>
        ) : (
          <Button disabled={saving} onClick={onReload}>
            {t("automation.common.reload")}
          </Button>
        )
      }
      title={t(familyId ? "eventRules.groups" : "eventRules.groups.defaults")}
    >
      {configuration ? (
        <dl className={styles.facts}>
          {facts.map((fact) => (
            <div key={fact.label}>
              <dt>{fact.label}</dt>
              <dd dir="auto">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className={styles.note} role="status">
          {t(configurationError ? "eventRules.loadFailed" : "bot.loading")}
        </p>
      )}
      {configuration && open ? (
        <form className={styles.groupsForm} onSubmit={onSave}>
          <fieldset className={styles.fields} disabled={saving}>
            {familyId ? null : (
              <label className={styles.field} htmlFor={`${id}-event`}>
                <span className={styles.label}>
                  {t("eventRules.when.event")}
                </span>
                <select
                  disabled={dirty}
                  id={`${id}-event`}
                  name={`${id}-event`}
                  onChange={(change) =>
                    onEvent(change.target.value as TicketEvent)
                  }
                  value={event}
                >
                  {ticketEvents.map((value) => (
                    <option key={value} value={value}>
                      {t(`eventRules.event.${value}`)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={styles.field} htmlFor={`${id}-scope`}>
              <span className={styles.label}>
                {t("eventRules.groups.scope")}
              </span>
              <select
                disabled={dirty}
                id={`${id}-scope`}
                name={`${id}-scope`}
                onChange={(change) => onGroup(change.target.value)}
                value={groupId}
              >
                <option value="">{t("eventRules.groups.all")}</option>
                {configuration.groups.map((group) => (
                  <option key={group.id} value={group.id}>
                    {group.display_name}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.field} htmlFor={`${id}-mode`}>
              <span className={styles.label}>
                {t("eventRules.groups.mode")}
              </span>
              <select
                disabled={!canWrite}
                id={`${id}-mode`}
                name={`${id}-mode`}
                onChange={(change) => {
                  const mode = change.target.value as Binding["mode"];
                  const offered = choices.some(
                    (row) => String(row.flow_version_id) === shownVersionId,
                  );
                  onChange({
                    ...binding,
                    mode,
                    flowVersionId:
                      mode === "CUSTOM"
                        ? (binding.flowVersionId ??
                          (offered ? shownVersionId! : null))
                        : null,
                  });
                }}
                value={untouched ? "LEGACY" : binding.mode}
              >
                {untouched ? (
                  <option disabled value="LEGACY">
                    {t("eventRules.groups.legacy")}
                  </option>
                ) : null}
                {(groupId
                  ? ["INHERIT", "CUSTOM", "OFF"]
                  : ["CUSTOM", "OFF"]
                ).map((mode) => (
                  <option key={mode} value={mode}>
                    {t(`eventRules.groups.mode.${mode}`)}
                  </option>
                ))}
              </select>
            </label>
            {binding.mode === "CUSTOM" ? (
              <label className={styles.field} htmlFor={`${id}-version`}>
                <span className={styles.label}>
                  {t("eventRules.groups.publishedVersion")}
                </span>
                <select
                  disabled={!canWrite}
                  id={`${id}-version`}
                  name={`${id}-version`}
                  onChange={(change) =>
                    onChange({
                      ...binding,
                      flowVersionId: change.target.value || null,
                    })
                  }
                  required
                  value={binding.flowVersionId ?? ""}
                >
                  <option value="">{t("eventRules.groups.choose")}</option>
                  {binding.flowVersionId &&
                  !choices.some(
                    (row) =>
                      String(row.flow_version_id) === binding.flowVersionId,
                  ) ? (
                    <option value={binding.flowVersionId}>
                      {t("eventRules.groups.currentVersion")}
                    </option>
                  ) : null}
                  {choices.map((row) => (
                    <option
                      key={String(row.flow_version_id)}
                      value={String(row.flow_version_id)}
                    >
                      {named(String(row.flow_version_id))}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </fieldset>
          <p className={styles.note}>
            {t("eventRules.groups.now", { name: describe(effective) })}
          </p>
          {moreVersions ? (
            <p className={styles.note}>{t("eventRules.groups.moreVersions")}</p>
          ) : null}
          <div className={styles.buttons}>
            <Button disabled={saving} onClick={onCancel}>
              {t(
                canWrite
                  ? "automation.common.cancel"
                  : "eventRules.groups.close",
              )}
            </Button>
            {canWrite ? (
              <Button
                disabled={!dirty || saving}
                type="submit"
                variant="primary"
              >
                {t(saving ? "bot.command.saving" : "eventRules.groups.save")}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
    </RuleCard>
  );
}
