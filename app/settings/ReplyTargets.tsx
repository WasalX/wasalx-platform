"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  HoursRow,
  TargetInput,
  TargetList,
  TargetRow,
} from "../../lib/hours-contract.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { pluralCategory } from "../../lib/i18n/translate.ts";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { PageActions } from "../PageActions";
import { Card, EmptyNote, Tag } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import {
  formatMinutes,
  MAX_TARGET_MINUTES,
  TARGET_PRESETS,
  TARGET_TIMES,
  targetInput,
  targetProblems,
  readKeptTarget,
  type TargetDraft,
  type TargetTime,
  type TimeDraft,
  timeDraft,
} from "./target-form";
import { listAll, type SetupArea } from "./setup-records";
import { SetupDialog, SetupListState, SetupNotice } from "./SetupNotice";
import setup from "./setup.module.css";
import { useSetupRecords } from "./use-setup-records";
import type { SetupScreenProps } from "./workspace-executor";
import { TargetAlerts } from "./TargetAlerts";
import styles from "./ReplyTargets.module.css";

const AREA: SetupArea = {
  name: "targets",
  list: "TARGET_LIST",
  create: "TARGET_CREATE",
  save: "TARGET_SAVE",
  remove: "TARGET_DELETE",
  idKey: "target_id",
};
const RETURN_TO = "/app?view=settings&tab=targets";
const timeLabel = {
  first_reply_minutes: "workspaceSetup.targets.firstReply",
  update_minutes: "workspaceSetup.targets.nextReply",
  close_minutes: "workspaceSetup.targets.close",
} as const satisfies Record<TargetTime, string>;

type Choice = { id: string; name: string; active?: boolean };
type Choices = { teams: Choice[]; hours: Choice[]; defaultHours: string };
/** id and version are null for a new target. */
type Edit = { id: string | null; version: string | null; draft: TargetDraft };

export function ReplyTargets(props: SetupScreenProps) {
  const { execute } = props;
  const { locale, t } = useI18n();
  const { records, state } = useSetupRecords<TargetRow, TargetList>(
    AREA,
    props,
  );
  const [edit, setEdit] = useState<Edit | null>(() =>
    readKeptTarget(records.keptDraft()),
  );
  const [choices, setChoices] = useState<Choices | "loading" | "failed">(
    "loading",
  );
  const [saved, setSaved] = useState(false);
  useEffect(() => records.dropDraft(), [records]);

  const loadChoices = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [teams, hours] = await Promise.all([
          listAll<Choice>(execute, "TEAM_LIST", {
            cursorKey: "before",
            limit: 50,
            signal,
          }),
          listAll<HoursRow>(execute, "HOURS_LIST", { signal }),
        ]);
        if (!signal?.aborted)
          setChoices({
            teams: teams.sort((a, b) => a.name.localeCompare(b.name, locale)),
            hours,
            defaultHours:
              (hours.find((item) => item.default) ?? hours[0])?.id ?? "",
          });
      } catch {
        if (!signal?.aborted) setChoices("failed");
      }
    },
    [execute, locale],
  );
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => void loadChoices(controller.signal));
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [loadChoices]);

  const rows = state.page?.items ?? [];
  const canManage = state.page?.can_manage === true;
  const locked = state.busy !== null || state.pending !== null || state.corrupt;
  const current = edit?.id
    ? rows.find((item) => item.id === edit.id)
    : undefined;
  const teamName = (id: string) =>
    typeof choices === "object"
      ? choices.teams.find((team) => team.id === id)?.name
      : undefined;

  const close = () => {
    setEdit(null);
    records.clearProblem();
  };
  const finish = () => {
    close();
    setSaved(true);
  };
  const save = async (draft: TargetDraft) => {
    if (!edit) return;
    const input: TargetInput = targetInput(draft);
    const outcome =
      edit.id === null
        ? await records.create(input)
        : await records.save(edit.id, edit.version!, input);
    if (outcome.state === "applied") finish();
    else if (
      outcome.state === "rejected" &&
      outcome.problem === "reauthenticate"
    )
      records.keepDraft({ ...edit, draft });
  };
  const remove = async () => {
    if (!edit?.id || !edit.version) return;
    const outcome = await records.remove(edit.id, edit.version);
    if (outcome.state === "applied") close();
  };
  const notice = (
    <SetupNotice
      onSettled={(outcome) => {
        // A write that was stopped leaves the form open, so it can be sent again.
        if (outcome.state === "applied") finish();
      }}
      records={records}
      returnTo={RETURN_TO}
      state={state}
    />
  );
  if (!state.page || state.load !== "ready")
    return (
      <div className={styles.screen}>
        {notice}
        <SetupListState records={records} state={state} />
      </div>
    );

  const time = (minutes: number | null) =>
    minutes === null ? (
      <span className={styles.none}>{t("workspaceSetup.targets.none")}</span>
    ) : (
      formatMinutes(minutes, locale)
    );
  const teams = (row: TargetRow) => {
    if (!row.editable) return <Tag>{t("workspaceSetup.targets.custom")}</Tag>;
    if (row.team_ids.length === 0)
      return (
        <span className={styles.none}>
          {t("workspaceSetup.targets.everyoneElse")}
        </span>
      );
    const names = row.team_ids.map(teamName);
    if (names.some((name) => name === undefined))
      return t(
        `workspaceSetup.targets.teams.${pluralCategory(locale, names.length)}`,
        { count: formatNumber(names.length, locale) },
      );
    return names.map((name, index) => (
      <Tag icon="people" hue="violet" key={row.team_ids[index]}>
        {name}
      </Tag>
    ));
  };
  // A column that says the same on every row only shows once it differs.
  const times = TARGET_TIMES.filter(
    (key) => key !== "update_minutes" || rows.some((row) => row[key] !== null),
  );
  const showHours = rows.some((row) => row.hours_id !== rows[0]?.hours_id);
  return (
    <div className={styles.screen}>
      {canManage ? (
        <PageActions>
          <span className={styles.saved} role="status">
            {saved && !edit ? t("workspaceSetup.state.saved") : null}
          </span>
          <Button
            disabled={locked}
            onClick={() => {
              setSaved(false);
              setEdit({ id: null, version: null, draft: newDraft() });
            }}
            variant="primary"
          >
            <span className={styles.add}>
              <MarketingIcon name="plus" />
              {t("workspaceSetup.targets.new")}
            </span>
          </Button>
        </PageActions>
      ) : null}
      {edit ? null : notice}
      <Card aria-label={t("workspaceSetup.targets.list")} flush>
        {rows.length === 0 ? (
          <EmptyNote icon="clock" title={t("workspaceSetup.targets.empty")} />
        ) : (
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">{t("workspaceSetup.targets.target")}</th>
                {times.map((key) => (
                  <th key={key} scope="col">
                    {t(timeLabel[key])}
                  </th>
                ))}
                {showHours ? (
                  <th scope="col">{t("workspaceSetup.targets.hours")}</th>
                ) : null}
                <th scope="col">{t("workspaceSetup.targets.usedFor")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr
                  data-opens={canManage && row.editable ? "true" : undefined}
                  key={row.id}
                >
                  <th scope="row">
                    {canManage && row.editable ? (
                      <button
                        className={styles.name}
                        disabled={locked}
                        onClick={() => {
                          setSaved(false);
                          setEdit({
                            id: row.id,
                            version: row.version,
                            draft: draftFromTarget(row),
                          });
                        }}
                        type="button"
                      >
                        <bdi>{row.name}</bdi>
                      </button>
                    ) : (
                      <bdi>{row.name}</bdi>
                    )}
                  </th>
                  {times.map((key) => (
                    <td data-label={t(timeLabel[key])} key={key}>
                      {time(row[key])}
                    </td>
                  ))}
                  {showHours ? (
                    <td data-label={t("workspaceSetup.targets.hours")}>
                      <bdi>{row.hours_name}</bdi>
                    </td>
                  ) : null}
                  <td data-label={t("workspaceSetup.targets.usedFor")}>
                    <span className={styles.teams}>{teams(row)}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {state.page.next_cursor ? (
        <Button
          className={styles.more}
          loading={state.loadingMore}
          onClick={() => void records.more()}
        >
          {t("workspaceSetup.state.more")}
        </Button>
      ) : null}
      <TargetAlerts
        execute={execute}
        recoveryScope={props.recoveryScope}
        teams={typeof choices === "object" ? choices.teams : []}
      />
      {edit && canManage ? (
        <TargetDialog
          busy={state.busy !== null}
          choices={choices}
          close={close}
          edit={edit}
          key={edit.id ?? "new"}
          kept={state.problem === "reauthenticate"}
          locked={locked}
          names={rows
            .filter((item) => item.id !== edit.id)
            .map((item) => item.name)}
          notice={
            state.problem === "conflict" ? (
              <SetupNotice
                conflict={
                  <>
                    <p>
                      {t(
                        !edit.id
                          ? "workspaceSetup.problem.conflict"
                          : !current
                            ? "workspaceSetup.targets.gone"
                            : current.version === edit.version
                              ? "workspaceSetup.targets.deleteRefused"
                              : "workspaceSetup.targets.conflict",
                      )}
                    </p>
                    {current && current.version !== edit.version ? (
                      <Button
                        onClick={() => {
                          setEdit({ ...edit, version: current.version });
                          records.clearProblem();
                        }}
                      >
                        {t("workspaceSetup.conflict.keep")}
                      </Button>
                    ) : null}
                    <Button onClick={close}>
                      {t("workspaceSetup.conflict.discard")}
                    </Button>
                  </>
                }
                onSettled={finish}
                records={records}
                returnTo={RETURN_TO}
                state={state}
              />
            ) : (
              notice
            )
          }
          onDelete={() => void remove()}
          onRetryChoices={() => {
            setChoices("loading");
            void loadChoices();
          }}
          onSave={(draft) => void save(draft)}
          row={current}
        />
      ) : null}
    </div>
  );
}

const newDraft = (): TargetDraft => ({
  name: "",
  hours_id: "",
  first_reply_minutes: timeDraft(30),
  update_minutes: timeDraft(null),
  close_minutes: timeDraft(null),
  everyone: false,
  team_ids: [],
});
const draftFromTarget = (row: TargetRow): TargetDraft => ({
  name: row.name,
  hours_id: row.hours_id,
  first_reply_minutes: timeDraft(row.first_reply_minutes),
  update_minutes: timeDraft(row.update_minutes),
  close_minutes: timeDraft(row.close_minutes),
  everyone: row.team_ids.length === 0,
  team_ids: row.team_ids,
});

function TargetDialog({
  busy,
  choices,
  close,
  edit,
  kept,
  locked,
  names,
  notice,
  onDelete,
  onRetryChoices,
  onSave,
  row,
}: {
  busy: boolean;
  choices: Choices | "loading" | "failed";
  close: () => void;
  edit: Edit;
  /** The form is stored for the way back from sign-in, so leaving needs no warning. */
  kept: boolean;
  locked: boolean;
  names: string[];
  notice: React.ReactNode;
  onDelete: () => void;
  onRetryChoices: () => void;
  onSave: (draft: TargetDraft) => void;
  row: TargetRow | undefined;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const [draft, setDraft] = useState(edit.draft);
  const [checked, setChecked] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const loaded = typeof choices === "object" ? choices : null;
  // A new target starts with the default hours once they are known.
  const value: TargetDraft = {
    ...draft,
    hours_id: draft.hours_id || (loaded?.defaultHours ?? ""),
  };
  const problems = checked ? targetProblems(value, names) : null;
  const dirty = JSON.stringify(draft) !== JSON.stringify(edit.draft);
  const set = (next: Partial<TargetDraft>) => setDraft({ ...draft, ...next });
  if (deleting && row)
    return (
      <SetupDialog
        busy={busy}
        close={() => setDeleting(false)}
        footer={(cancel) => (
          <>
            <Button data-modal-initial-focus disabled={busy} onClick={cancel}>
              {t(
                row.used_by ? "common.actions.close" : "common.actions.cancel",
              )}
            </Button>
            {row.used_by ? null : (
              <Button
                disabled={locked}
                loading={busy}
                onClick={onDelete}
                variant="danger"
              >
                {t("workspaceSetup.targets.delete")}
              </Button>
            )}
          </>
        )}
        key="delete"
        title={t("workspaceSetup.targets.deleteTitle", { name: row.name })}
      >
        {notice}
        <p>
          {row.used_by
            ? t(
                `workspaceSetup.targets.deleteUsed.${pluralCategory(locale, row.used_by)}`,
                { count: formatNumber(row.used_by, locale) },
              )
            : t("workspaceSetup.targets.deleteBody")}
        </p>
      </SetupDialog>
    );
  return (
    <SetupDialog
      busy={busy}
      close={close}
      dirty={dirty && !kept}
      footer={(cancel) => (
        <>
          {row ? (
            <Button
              data-start=""
              disabled={locked}
              onClick={() => setDeleting(true)}
              variant="danger"
            >
              {t("workspaceSetup.targets.delete")}
            </Button>
          ) : null}
          <Button disabled={busy} onClick={cancel}>
            {t("common.actions.cancel")}
          </Button>
          <Button
            disabled={locked || !loaded || (Boolean(edit.id) && !dirty)}
            loading={busy}
            type="submit"
            variant="primary"
          >
            {t("common.actions.save")}
          </Button>
        </>
      )}
      onSubmit={() => {
        if (locked || !loaded) return;
        setChecked(true);
        if (targetProblems(value, names))
          window.requestAnimationFrame(() =>
            bodyRef.current
              ?.querySelector<HTMLElement>(
                '[aria-invalid="true"], [data-problem]',
              )
              ?.focus(),
          );
        else onSave(value);
      }}
      title={t(
        edit.id ? "workspaceSetup.targets.edit" : "workspaceSetup.targets.new",
      )}
    >
      {notice}
      <div className={styles.form} ref={bodyRef}>
        <div className={setup.field}>
          <label htmlFor={`${id}-name`}>{t("workspaceSetup.name.label")}</label>
          <input
            aria-describedby={problems?.name ? `${id}-name-error` : undefined}
            aria-invalid={problems?.name ? true : undefined}
            autoComplete="off"
            className={setup.control}
            data-modal-initial-focus
            dir="auto"
            id={`${id}-name`}
            maxLength={150}
            onChange={(event) => set({ name: event.target.value })}
            value={value.name}
          />
          {problems?.name ? (
            <p className={setup.error} id={`${id}-name-error`}>
              {t(`workspaceSetup.name.${problems.name}`)}
            </p>
          ) : null}
        </div>
        {TARGET_TIMES.map((key) => (
          <TimeField
            invalid={problems?.times.includes(key) ?? false}
            key={key}
            label={t(timeLabel[key])}
            onChange={(next) => set({ [key]: next })}
            presets={TARGET_PRESETS[key]}
            value={value[key]}
          />
        ))}
        {problems?.noTime ? (
          <p className={setup.error} data-problem tabIndex={-1}>
            {t("workspaceSetup.targets.noTime")}
          </p>
        ) : null}
        {choices === "failed" ? (
          <div className={setup.notice} role="alert">
            <p>{t("workspaceSetup.targets.choicesFailed")}</p>
            <Button onClick={onRetryChoices}>
              {t("common.actions.retry")}
            </Button>
          </div>
        ) : null}
        {loaded ? (
          <>
            <div className={setup.field}>
              <label htmlFor={`${id}-hours`}>
                {t("workspaceSetup.targets.hours")}
              </label>
              <select
                aria-invalid={problems?.hours ? true : undefined}
                className={setup.control}
                id={`${id}-hours`}
                onChange={(event) => set({ hours_id: event.target.value })}
                value={value.hours_id}
              >
                {row &&
                !loaded.hours.some((item) => item.id === row.hours_id) ? (
                  <option value={row.hours_id}>{row.hours_name}</option>
                ) : null}
                {loaded.hours.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
              {problems?.hours ? (
                <p className={setup.error}>
                  {t("workspaceSetup.targets.noHours")}
                </p>
              ) : null}
            </div>
            <TeamsField
              invalid={problems?.teams ?? false}
              onChange={set}
              teams={loaded.teams}
              value={value}
            />
          </>
        ) : null}
      </div>
    </SetupDialog>
  );
}

function TimeField({
  invalid,
  label,
  onChange,
  presets,
  value,
}: {
  invalid: boolean;
  label: string;
  onChange: (value: TimeDraft) => void;
  presets: readonly number[];
  value: TimeDraft;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const listed =
    value.choice === "none" ||
    value.choice === "other" ||
    presets.includes(value.choice)
      ? presets
      : [...presets, value.choice].sort((a, b) => a - b);
  return (
    <div className={setup.field}>
      <label htmlFor={id}>{label}</label>
      <select
        className={setup.control}
        id={id}
        onChange={(event) => {
          const next = event.target.value;
          onChange({
            ...value,
            choice: next === "none" || next === "other" ? next : Number(next),
          });
        }}
        value={value.choice}
      >
        <option value="none">{t("workspaceSetup.targets.none")}</option>
        {listed.map((minutes) => (
          <option key={minutes} value={minutes}>
            {formatMinutes(minutes, locale)}
          </option>
        ))}
        <option value="other">{t("workspaceSetup.targets.other")}</option>
      </select>
      {value.choice === "other" ? (
        <div className={setup.pair}>
          <input
            aria-describedby={invalid ? `${id}-error` : undefined}
            aria-invalid={invalid || undefined}
            aria-label={t("workspaceSetup.targets.amount", { time: label })}
            autoComplete="off"
            className={setup.control}
            inputMode="numeric"
            maxLength={6}
            onChange={(event) =>
              onChange({ ...value, amount: event.target.value })
            }
            value={value.amount}
          />
          <select
            aria-label={t("workspaceSetup.targets.unit", { time: label })}
            className={setup.control}
            onChange={(event) =>
              onChange({
                ...value,
                unit: event.target.value as TimeDraft["unit"],
              })
            }
            value={value.unit}
          >
            <option value="minutes">
              {t("workspaceSetup.targets.minutes")}
            </option>
            <option value="hours">
              {t("workspaceSetup.targets.hoursUnit")}
            </option>
          </select>
        </div>
      ) : null}
      {invalid ? (
        <p className={setup.error} id={`${id}-error`}>
          {t("workspaceSetup.targets.amountInvalid", {
            max: formatNumber(MAX_TARGET_MINUTES / 60, locale),
          })}
        </p>
      ) : null}
    </div>
  );
}

function TeamsField({
  invalid,
  onChange,
  teams,
  value,
}: {
  invalid: boolean;
  onChange: (value: Partial<TargetDraft>) => void;
  teams: Choice[];
  value: TargetDraft;
}) {
  const { t } = useI18n();
  const name = useId();
  return (
    <fieldset className={setup.field}>
      <legend>{t("workspaceSetup.targets.usedFor")}</legend>
      {[true, false].map((everyone) => (
        <label className={setup.check} key={String(everyone)}>
          <input
            checked={value.everyone === everyone}
            name={name}
            onChange={() => onChange({ everyone })}
            type="radio"
          />
          {t(
            everyone
              ? "workspaceSetup.targets.everyoneElse"
              : "workspaceSetup.targets.chosenTeams",
          )}
        </label>
      ))}
      {value.everyone ? null : (
        <div
          className={styles.teamChoices}
          data-problem={invalid || undefined}
          tabIndex={invalid ? -1 : undefined}
        >
          {teams.map((team) => (
            <label className={setup.check} key={team.id}>
              <input
                checked={value.team_ids.includes(team.id)}
                onChange={(event) =>
                  onChange({
                    team_ids: event.target.checked
                      ? [...value.team_ids, team.id]
                      : value.team_ids.filter((item) => item !== team.id),
                  })
                }
                type="checkbox"
              />
              <bdi>{team.name}</bdi>
            </label>
          ))}
        </div>
      )}
      {invalid ? (
        <p className={setup.error}>{t("workspaceSetup.targets.noTeams")}</p>
      ) : null}
    </fieldset>
  );
}
