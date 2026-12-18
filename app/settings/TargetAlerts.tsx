"use client";

import { useCallback, useId, useState } from "react";
import type { TargetAlerts as Alerts } from "../../lib/hours-contract.ts";
import { Card, SectionHead } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import {
  ConflictNotice,
  SetupStatus,
  type SetupConflict,
} from "./conversation-setup-ui";
import { formatMinutes } from "./target-form";
import { useConversationSetup, useSetupLoad } from "./use-conversation-setup";
import type { SetupScreenProps } from "./workspace-executor";
import setup from "./setup.module.css";
import styles from "./ReplyTargets.module.css";

const WARN_MINUTES = [5, 10, 15, 30, 60];
type Team = { id: string; name: string; active?: boolean };
type Form = Pick<Alerts, "warn_minutes" | "missed_team_id">;
const formOf = ({ warn_minutes, missed_team_id }: Form): Form => ({
  warn_minutes,
  missed_team_id,
});
const same = (one: Form, other: Form) =>
  one.warn_minutes === other.warn_minutes &&
  one.missed_team_id === other.missed_team_id;

/** Who hears before a reply target runs out and after it is missed. Shows nothing while the help desk cannot do this. */
export function TargetAlerts({
  execute,
  recoveryScope,
  teams,
}: SetupScreenProps & { teams: Team[] }) {
  const { locale, t } = useI18n();
  const id = useId();
  /** The person's choices and the settings they started from; null while nothing is changed. */
  const [draft, setDraft] = useState<{ base: Alerts; form: Form } | null>(null);
  const [conflict, setConflict] = useState<SetupConflict<Alerts> | null>(null);
  const [reading, setReading] = useState(false);
  const settings = useSetupLoad(
    useCallback(
      (signal: AbortSignal) =>
        execute<Alerts>("TARGET_ALERTS_SHOW", {}, signal),
      [execute],
    ),
    draft === null,
  );
  const reset = () => {
    setDraft(null);
    setConflict(null);
  };
  const write = useConversationSetup({
    area: "targetAlerts",
    execute,
    onApplied: () => {
      reset();
      void settings.reload();
    },
    recoveryScope,
  });
  const readLatest = async () => {
    setReading(true);
    const latest = await settings.reload();
    setReading(false);
    setConflict({ kind: "changed", latest });
  };
  const status = <SetupStatus setup={write} tab="targets" />;
  const data = settings.data;
  // An unknown save is still settled here when the settings themselves do not load.
  if (!data) return write.pending ? status : null;

  const base = draft?.base ?? data;
  const value = draft?.form ?? formOf(data);
  const before = (minutes: number) =>
    t("workspaceSetup.targets.alerts.before", {
      time: formatMinutes(minutes, locale),
    });
  const teamName =
    teams.find((team) => team.id === value.missed_team_id)?.name ??
    [base, data].find((row) => row.missed_team_id === value.missed_team_id)
      ?.missed_team_name ??
    "";
  const head = (
    <SectionHead
      id={`${id}-title`}
      title={t("workspaceSetup.targets.alerts.title")}
    />
  );
  if (!data.can_manage)
    return (
      <Card aria-labelledby={`${id}-title`} className={styles.alerts}>
        {head}
        <dl className={styles.alertFields}>
          <div className={setup.field}>
            <dt>{t("workspaceSetup.targets.alerts.warn")}</dt>
            <dd>
              {data.warn_minutes === null
                ? t("workspaceSetup.targets.alerts.never")
                : before(data.warn_minutes)}
            </dd>
          </div>
          <div className={setup.field}>
            <dt>{t("workspaceSetup.targets.alerts.tell")}</dt>
            <dd>
              {data.missed_team_id === null ? (
                t("workspaceSetup.targets.alerts.nobody")
              ) : (
                <bdi>{teamName}</bdi>
              )}
            </dd>
          </div>
        </dl>
      </Card>
    );

  const locked = write.blocked || reading;
  const change = (part: Partial<Form>) => {
    const form = { ...value, ...part };
    write.dismiss();
    setDraft(same(form, formOf(base)) ? null : { base, form });
  };
  const save = async () => {
    setConflict(null);
    const outcome = await write.run("TARGET_ALERTS_SAVE", {
      ...value,
      expected_version: base.version,
    });
    if (outcome === "conflict") await readLatest();
  };
  const minutes = [...new Set([...WARN_MINUTES, value.warn_minutes ?? 5])].sort(
    (one, other) => one - other,
  );
  const listed = teams.filter(
    (team) => team.active !== false || team.id === value.missed_team_id,
  );
  // The chosen team stays selected while the teams load or when they do not.
  const missing =
    value.missed_team_id !== null &&
    !listed.some((team) => team.id === value.missed_team_id);
  return (
    <Card
      aria-labelledby={`${id}-title`}
      className={styles.alerts}
      data-unsaved={draft !== null || undefined}
    >
      {head}
      {status}
      <ConflictNotice
        busy={reading}
        conflict={conflict}
        onKeep={(latest) => {
          setDraft(
            same(value, formOf(latest)) ? null : { base: latest, form: value },
          );
          setConflict(null);
        }}
        onLatest={(latest) => (latest ? reset() : void readLatest())}
      />
      <div className={styles.alertFields}>
        <div className={setup.field}>
          <label htmlFor={`${id}-warn`}>
            {t("workspaceSetup.targets.alerts.warn")}
          </label>
          <select
            className={setup.control}
            disabled={locked}
            id={`${id}-warn`}
            onChange={(event) =>
              change({
                warn_minutes: event.target.value
                  ? Number(event.target.value)
                  : null,
              })
            }
            value={value.warn_minutes ?? ""}
          >
            <option value="">{t("workspaceSetup.targets.alerts.never")}</option>
            {minutes.map((item) => (
              <option key={item} value={item}>
                {before(item)}
              </option>
            ))}
          </select>
        </div>
        <div className={setup.field}>
          <label htmlFor={`${id}-tell`}>
            {t("workspaceSetup.targets.alerts.tell")}
          </label>
          <select
            aria-describedby={`${id}-readers`}
            className={setup.control}
            disabled={locked}
            id={`${id}-tell`}
            onChange={(event) =>
              change({ missed_team_id: event.target.value || null })
            }
            value={value.missed_team_id ?? ""}
          >
            <option value="">
              {t("workspaceSetup.targets.alerts.nobody")}
            </option>
            {missing ? (
              <option value={value.missed_team_id!}>{teamName}</option>
            ) : null}
            {listed.map((team) => (
              <option key={team.id} value={team.id}>
                {team.name}
              </option>
            ))}
          </select>
          {value.missed_team_id === null ? null : (
            <p className={styles.alertNote} id={`${id}-readers`}>
              {t("workspaceSetup.targets.alerts.readers")}
            </p>
          )}
        </div>
      </div>
      {draft ? (
        <div className={styles.alertActions}>
          <Button disabled={locked} onClick={reset}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            disabled={locked || conflict !== null}
            loading={write.busy && !write.pending}
            onClick={() => void save()}
            variant="primary"
          >
            {t("common.actions.save")}
          </Button>
        </div>
      ) : null}
    </Card>
  );
}
