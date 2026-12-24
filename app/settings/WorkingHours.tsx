"use client";

import { useEffect, useId, useRef, useState } from "react";
import type {
  Holiday,
  HoursDays,
  HoursList,
  HoursRange,
  HoursRow,
  TargetRow,
  WeekDay,
} from "../../lib/hours-contract.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { pluralCategory } from "../../lib/i18n/translate.ts";
import { useI18n, useRelativeClock } from "../I18nProvider";
import { PageActions } from "../PageActions";
import { MarketingIcon } from "../MarketingIcon";
import {
  Card,
  IconButton,
  IconTile,
  Row,
  SectionHead,
  Tag,
} from "../design-system/kit";
import { Button } from "../design-system/primitives";
import {
  DISPLAY_DAYS,
  draftFromRow,
  formatClock,
  formatDay,
  formatHolidayDate,
  formatZone,
  hoursInput,
  hoursProblems,
  MAX_HOLIDAYS,
  MAX_RANGES,
  openState,
  rangeProblem,
  readKeptDraft,
  splitOvernight,
  timeChoices,
  type HoursDraft,
  type HoursProblems,
} from "./hours-form";
import { listAll, type SetupArea } from "./setup-records";
import { SetupDialog, SetupListState, SetupNotice } from "./SetupNotice";
import setup from "./setup.module.css";
import { useSetupRecords } from "./use-setup-records";
import type { SetupScreenProps } from "./workspace-executor";
import styles from "./WorkingHours.module.css";

const AREA: SetupArea = {
  name: "hours",
  list: "HOURS_LIST",
  create: "HOURS_CREATE",
  save: "HOURS_SAVE",
  remove: "HOURS_DELETE",
  idKey: "hours_id",
};
const RETURN_TO = "/app?view=settings&tab=hours";
const FIRST_RANGE: HoursRange = ["09:00", "17:00"];
const NEW_WEEK = Object.fromEntries(
  DISPLAY_DAYS.map((day) => [
    day,
    { active: !["fri", "sat", "sun"].includes(day), ranges: [FIRST_RANGE] },
  ]),
) as HoursDays;

/** version and id are null for hours that are not saved yet. */
type Edit = { id: string | null; version: string | null; value: HoursDraft };
type Dialog =
  | { kind: "details"; create: boolean }
  | { kind: "delete" }
  | { kind: "holiday"; date: string | null }
  | { kind: "copy"; day: WeekDay };

const HOLIDAYS_SHOWN = 5;

export function WorkingHours(props: SetupScreenProps) {
  const { locale, t } = useI18n();
  const now = useRelativeClock();
  const { records, state } = useSetupRecords<HoursRow, HoursList>(AREA, props);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // A form kept over a sign-in opens again. Nothing of it shows before the list has loaded.
  const [edit, setEdit] = useState<Edit | null>(() =>
    readKeptDraft(records.keptDraft()),
  );
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [checked, setChecked] = useState(false);
  const [saved, setSaved] = useState(false);
  const formRef = useRef<HTMLDivElement>(null);
  useEffect(() => records.dropDraft(), [records]);

  const rows = state.page?.items ?? [];
  const row = edit
    ? rows.find((item) => item.id === edit.id)
    : (rows.find((item) => item.id === selectedId) ??
      rows.find((item) => item.default) ??
      rows[0]);
  const draft = edit?.value ?? (row ? draftFromRow(row) : null);
  const canManage = state.page?.can_manage === true;
  const editable = canManage && (row?.editable ?? true);
  const locked = state.busy !== null || state.pending !== null || state.corrupt;
  const problems =
    checked && draft
      ? hoursProblems(
          draft,
          rows.filter((item) => item !== row).map((item) => item.name),
        )
      : null;

  const change = (value: HoursDraft) => {
    setSaved(false);
    const base = edit ?? { id: row!.id, version: row!.version };
    const same =
      row?.version === base.version &&
      row &&
      JSON.stringify(draftFromRow(row)) === JSON.stringify(value);
    setEdit(same ? null : { id: base.id, version: base.version, value });
  };
  const reset = () => {
    setEdit(null);
    setChecked(false);
    records.clearProblem();
  };
  const mayLeave = () =>
    !edit || window.confirm(t("tenant.settings.confirmLeave"));
  const open = (id: string) => {
    if (id === row?.id || !mayLeave()) return;
    reset();
    setSaved(false);
    setSelectedId(id);
  };
  const settled = (id: string | null) => {
    reset();
    if (id) setSelectedId(id);
    setSaved(true);
  };

  const save = async () => {
    if (!edit || !draft || locked) return;
    setChecked(true);
    if (
      hoursProblems(
        draft,
        rows.filter((item) => item !== row).map((item) => item.name),
      )
    ) {
      window.requestAnimationFrame(() =>
        formRef.current
          ?.querySelector<HTMLElement>('[aria-invalid="true"], [data-problem]')
          ?.focus(),
      );
      return;
    }
    const input = hoursInput(draft);
    const outcome =
      edit.id === null
        ? await records.create(input)
        : await records.save(edit.id, edit.version!, input);
    if (outcome.state === "applied") settled(outcome.id);
    else if (
      outcome.state === "rejected" &&
      outcome.problem === "reauthenticate"
    )
      records.keepDraft({ id: edit.id, version: edit.version, draft });
  };
  const remove = async () => {
    if (!row || locked) return;
    const outcome = await records.remove(row.id, row.version);
    if (outcome.state === "applied" || outcome.state === "unknown")
      setDialog(null);
    if (outcome.state === "applied") {
      reset();
      setSelectedId(null);
    }
  };

  const notice = (
    <SetupNotice
      conflict={
        edit ? (
          <>
            <p>
              {t(
                row
                  ? "workspaceSetup.hours.conflict"
                  : "workspaceSetup.hours.gone",
              )}
            </p>
            <Button onClick={reset}>
              {t(
                row
                  ? "workspaceSetup.conflict.latest"
                  : "workspaceSetup.conflict.discard",
              )}
            </Button>
            {row ? (
              <Button
                onClick={() => {
                  setEdit({ ...edit, version: row.version });
                  records.clearProblem();
                }}
              >
                {t("workspaceSetup.conflict.keep")}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
      onSettled={(outcome) => {
        if (outcome.state === "applied") settled(outcome.id);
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

  const upcoming = draft?.holidays ?? [];
  // The step-up link must not ask about leaving: the form is kept for the way back.
  const unsaved = Boolean(edit) && state.problem !== "reauthenticate";
  return (
    <div className={styles.screen} data-unsaved={unsaved || undefined}>
      {editable && draft ? (
        <PageActions>
          <span className={styles.saved} role="status">
            {saved && !edit ? t("workspaceSetup.state.saved") : null}
          </span>
          {edit && !edit.id ? (
            <Button
              disabled={locked}
              onClick={() => {
                if (mayLeave()) reset();
              }}
            >
              {t("common.actions.cancel")}
            </Button>
          ) : null}
          <Button
            disabled={!edit || locked}
            loading={state.busy === "write" && dialog === null}
            onClick={() => void save()}
            variant="primary"
          >
            {t("common.actions.save")}
          </Button>
        </PageActions>
      ) : null}
      {dialog?.kind === "delete" ? null : notice}
      <div className={styles.columns}>
        <div className={styles.main} ref={formRef}>
          {draft ? (
            <Card aria-labelledby="hours-title">
              <div className={styles.head}>
                <h2 id="hours-title">
                  <bdi>{draft.name}</bdi>
                </h2>
                <span className={styles.zone}>
                  {formatZone(draft.timezone, locale)}
                </span>
                {editable ? (
                  <IconButton
                    aria-invalid={problems?.name ? true : undefined}
                    icon="settings"
                    label={t("workspaceSetup.hours.details")}
                    onClick={() =>
                      setDialog({ kind: "details", create: false })
                    }
                  />
                ) : null}
              </div>
              {problems?.name ? (
                <p className={setup.error}>
                  {t(`workspaceSetup.name.${problems.name}`)}
                </p>
              ) : null}
              {row && !row.editable ? (
                <p className={styles.note}>
                  {t("workspaceSetup.hours.notEditable")}
                </p>
              ) : (
                <Week
                  days={draft.days}
                  editable={editable}
                  onChange={(days) => change({ ...draft, days })}
                  onCopy={(day) => setDialog({ kind: "copy", day })}
                  problems={problems}
                />
              )}
            </Card>
          ) : null}
        </div>
        <div className={styles.side}>
          <Card aria-labelledby="schedules-title">
            <SectionHead
              action={
                canManage ? (
                  <Button
                    disabled={locked}
                    onClick={() => {
                      if (!mayLeave()) return;
                      reset();
                      setDialog({ kind: "details", create: true });
                    }}
                  >
                    <Add label={t("workspaceSetup.hours.add")} />
                  </Button>
                ) : undefined
              }
              id="schedules-title"
              title={t("workspaceSetup.hours.schedules")}
            />
            {rows.length === 0 && !edit ? (
              <p className={styles.note}>{t("workspaceSetup.hours.none")}</p>
            ) : null}
            <ul className={styles.list} role="list">
              {edit && !edit.id ? (
                <li>
                  <Row
                    detail={t("workspaceSetup.hours.unsaved")}
                    lead={<IconTile hue="violet" icon="clock" />}
                    title={<bdi>{edit.value.name}</bdi>}
                  />
                </li>
              ) : null}
              {rows.map((item) => (
                <li
                  aria-current={item === row ? "true" : undefined}
                  key={item.id}
                >
                  <Row
                    detail={<OpenLabel hours={item} now={now} />}
                    end={
                      item.default ? (
                        <Tag filled hue="violet">
                          {t("workspaceSetup.hours.default")}
                        </Tag>
                      ) : null
                    }
                    lead={
                      <IconTile
                        hue={item === row ? "violet" : "gray"}
                        icon="clock"
                      />
                    }
                    onOpen={() => open(item.id)}
                    title={<bdi>{item.name}</bdi>}
                  >
                    <small>
                      {formatZone(item.timezone, locale)}
                      {item.used_by > 0
                        ? ` · ${t(
                            `workspaceSetup.hours.uses.${pluralCategory(locale, item.used_by)}`,
                            { count: formatNumber(item.used_by, locale) },
                          )}`
                        : null}
                    </small>
                  </Row>
                </li>
              ))}
            </ul>
            {state.page.next_cursor ? (
              <Button
                loading={state.loadingMore}
                onClick={() => void records.more()}
              >
                {t("workspaceSetup.state.more")}
              </Button>
            ) : null}
          </Card>
          {draft && row?.editable !== false ? (
            <DaysOff
              editable={editable}
              holidays={upcoming}
              now={now}
              onOpen={(date) => setDialog({ kind: "holiday", date })}
            />
          ) : null}
        </div>
      </div>
      {dialog?.kind === "details" ? (
        <DetailsDialog
          close={() => setDialog(null)}
          create={dialog.create}
          draft={
            dialog.create
              ? {
                  name: "",
                  timezone:
                    (rows.find((item) => item.default) ?? rows[0])?.timezone ??
                    "UTC",
                  days: NEW_WEEK,
                  holidays: [],
                  makeDefault: rows.length === 0,
                }
              : draft!
          }
          isDefault={!dialog.create && row?.default === true}
          names={rows
            .filter((item) => dialog.create || item !== row)
            .map((item) => item.name)}
          onDelete={
            !dialog.create && row ? () => setDialog({ kind: "delete" }) : null
          }
          onDone={(value) => {
            setDialog(null);
            if (dialog.create) {
              setSaved(false);
              setEdit({ id: null, version: null, value });
            } else change(value);
          }}
          timezones={state.page.timezones}
        />
      ) : null}
      {dialog?.kind === "delete" && row ? (
        <DeleteDialog
          busy={state.busy !== null}
          close={() => {
            setDialog(null);
            records.clearProblem();
          }}
          execute={props.execute}
          notice={notice}
          onDelete={() => void remove()}
          refused={state.problem === "conflict"}
          row={row}
        />
      ) : null}
      {dialog?.kind === "holiday" && draft ? (
        <HolidayDialog
          close={() => setDialog(null)}
          current={
            draft.holidays.find((item) => item.date === dialog.date) ?? null
          }
          holidays={draft.holidays}
          onDone={(holidays) => {
            setDialog(null);
            change({ ...draft, holidays });
          }}
        />
      ) : null}
      {dialog?.kind === "copy" && draft ? (
        <CopyDialog
          close={() => setDialog(null)}
          day={dialog.day}
          onDone={(days) => {
            setDialog(null);
            const source = draft.days[dialog.day];
            change({
              ...draft,
              days: {
                ...draft.days,
                ...Object.fromEntries(days.map((day) => [day, source])),
              },
            });
          }}
        />
      ) : null}
    </div>
  );
}

function Add({ label }: { label: string }) {
  return (
    <span className={styles.add}>
      <MarketingIcon name="plus" />
      {label}
    </span>
  );
}

function OpenLabel({ hours, now }: { hours: HoursRow; now: number }) {
  const { locale, t } = useI18n();
  if (!hours.editable) return t("workspaceSetup.hours.custom");
  const status = openState(hours, now);
  if (status.state !== "opens")
    return t(
      status.state === "open"
        ? "workspaceSetup.hours.open"
        : "workspaceSetup.hours.closed",
    );
  const time = formatClock(status.time, locale);
  if (status.inDays === 0) return t("workspaceSetup.hours.opensAt", { time });
  return t("workspaceSetup.hours.opensOn", {
    time,
    day:
      status.inDays < 7
        ? formatDay(
            DISPLAY_DAYS[new Date(`${status.date}T00:00Z`).getUTCDay()]!,
            locale,
          )
        : formatHolidayDate(status.date, locale, now),
  });
}

function Week({
  days,
  editable,
  onChange,
  onCopy,
  problems,
}: {
  days: HoursDays;
  editable: boolean;
  onChange: (days: HoursDays) => void;
  onCopy: (day: WeekDay) => void;
  problems: HoursProblems | null;
}) {
  const { locale, t } = useI18n();
  const [expanded, setExpanded] = useState<WeekDay | null>(null);
  const setRanges = (day: WeekDay, ranges: HoursRange[]) =>
    onChange({ ...days, [day]: { active: true, ranges } });
  return (
    <>
      {problems?.week ? (
        <p className={setup.error} data-problem tabIndex={-1}>
          {t("workspaceSetup.week.closed")}
        </p>
      ) : null}
      <ul className={styles.week} role="list">
        {DISPLAY_DAYS.map((day) => {
          const { active, ranges } = days[day];
          const name = formatDay(day, locale);
          const problem = active ? rangeProblem(ranges) : null;
          const last = ranges.at(-1);
          return (
            <li key={day}>
              <div className={styles.day}>
                {editable ? (
                  <button
                    aria-checked={active}
                    aria-label={name}
                    className={`switch ${active ? "on" : ""}`}
                    onClick={() =>
                      onChange({
                        ...days,
                        [day]: {
                          active: !active,
                          ranges: ranges.length ? ranges : [FIRST_RANGE],
                        },
                      })
                    }
                    role="switch"
                    type="button"
                  >
                    <span />
                  </button>
                ) : null}
                {editable && active ? (
                  <button
                    aria-expanded={expanded === day}
                    className={styles.dayName}
                    onClick={() => setExpanded(expanded === day ? null : day)}
                    type="button"
                  >
                    {name}
                    <MarketingIcon name="chevrondown" />
                  </button>
                ) : (
                  <span className={styles.dayName}>{name}</span>
                )}
                {active ? (
                  <ul className={styles.ranges} role="list">
                    {ranges.map(([start, end], index) => (
                      <li key={index}>
                        {editable ? (
                          <>
                            {(["opens", "closes"] as const).map((side) => (
                              <TimeSelect
                                end={side === "closes"}
                                invalid={problem?.index === index}
                                key={side}
                                label={
                                  ranges.length > 1
                                    ? t(`workspaceSetup.week.${side}Nth`, {
                                        day: name,
                                        number: formatNumber(index + 1, locale),
                                      })
                                    : t(`workspaceSetup.week.${side}`, {
                                        day: name,
                                      })
                                }
                                onChange={(value) =>
                                  setRanges(
                                    day,
                                    ranges.map((range, at) =>
                                      at === index
                                        ? side === "opens"
                                          ? [value, range[1]]
                                          : [range[0], value]
                                        : range,
                                    ),
                                  )
                                }
                                value={side === "opens" ? start : end}
                              />
                            ))}
                            {ranges.length > 1 ? (
                              <IconButton
                                icon="close"
                                label={t("workspaceSetup.week.removeRange", {
                                  day: name,
                                  number: formatNumber(index + 1, locale),
                                })}
                                onClick={() =>
                                  setRanges(
                                    day,
                                    ranges.filter((_, at) => at !== index),
                                  )
                                }
                              />
                            ) : null}
                          </>
                        ) : (
                          t("workspaceSetup.week.range", {
                            start: formatClock(start, locale),
                            end: formatClock(end, locale),
                          })
                        )}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className={styles.closed}>
                    {t("workspaceSetup.hours.closed")}
                  </span>
                )}
              </div>
              {editable && problem ? (
                <div className={styles.dayNote} role="alert">
                  <p className={setup.error}>
                    {t(`workspaceSetup.week.${problem.problem}`)}
                  </p>
                  {problem.problem === "overnight" ? (
                    <Button
                      onClick={() =>
                        onChange(splitOvernight(days, day, problem.index))
                      }
                    >
                      {t("workspaceSetup.week.split")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {editable && active && expanded === day ? (
                <div className={styles.dayNote}>
                  <Button
                    disabled={ranges.length >= MAX_RANGES}
                    onClick={() =>
                      setRanges(day, [...ranges, followingRange(last)])
                    }
                  >
                    {t("workspaceSetup.week.addRange")}
                  </Button>
                  <Button onClick={() => onCopy(day)}>
                    {t("workspaceSetup.week.copy")}
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** One hour after the last time, for two hours, so a lunch break needs few changes. */
function followingRange(last: HoursRange | undefined): HoursRange {
  const hour = Number((last?.[1] ?? "08:00").slice(0, 2)) + 1;
  const at = (value: number) => `${String(value).padStart(2, "0")}:00`;
  if (hour >= 23) return ["00:00", "01:00"];
  return [at(hour), hour + 2 > 23 ? "23:59" : at(hour + 2)];
}

function TimeSelect({
  end,
  invalid,
  label,
  onChange,
  value,
}: {
  end: boolean;
  invalid: boolean;
  label: string;
  onChange: (value: string) => void;
  value: string;
}) {
  const { locale } = useI18n();
  return (
    <select
      aria-invalid={invalid || undefined}
      aria-label={label}
      className={styles.time}
      onChange={(event) => onChange(event.target.value)}
      value={value}
    >
      {timeChoices(value, end).map((time) => (
        <option key={time} value={time}>
          {formatClock(time, locale)}
        </option>
      ))}
    </select>
  );
}

function DaysOff({
  editable,
  holidays,
  now,
  onOpen,
}: {
  editable: boolean;
  holidays: Holiday[];
  now: number;
  onOpen: (date: string | null) => void;
}) {
  const { locale, t } = useI18n();
  const [all, setAll] = useState(false);
  const today = new Date(now).toISOString().slice(0, 10);
  const sorted = [...holidays].sort((a, b) => a.date.localeCompare(b.date));
  const next = sorted.filter((item) => item.date >= today);
  const shown = all ? sorted : next.slice(0, HOLIDAYS_SHOWN);
  return (
    <Card aria-labelledby="days-off-title">
      <SectionHead
        action={
          editable ? (
            <Button
              disabled={holidays.length >= MAX_HOLIDAYS}
              onClick={() => onOpen(null)}
            >
              <Add label={t("workspaceSetup.holiday.add")} />
            </Button>
          ) : undefined
        }
        id="days-off-title"
        title={t("workspaceSetup.holiday.title")}
      />
      {shown.length ? (
        <ul className={styles.list} role="list">
          {shown.map((item) => (
            <li key={item.date}>
              <Row
                detail={
                  item.name ? formatHolidayDate(item.date, locale, now) : null
                }
                lead={<IconTile icon="calendar" />}
                onOpen={editable ? () => onOpen(item.date) : undefined}
                title={
                  item.name ? (
                    <bdi>{item.name}</bdi>
                  ) : (
                    formatHolidayDate(item.date, locale, now)
                  )
                }
              />
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.note}>{t("workspaceSetup.holiday.none")}</p>
      )}
      {sorted.length > shown.length || all ? (
        <Button onClick={() => setAll(!all)}>
          {all
            ? t("workspaceSetup.holiday.showNext")
            : t("workspaceSetup.holiday.showAll", {
                count: formatNumber(sorted.length, locale),
              })}
        </Button>
      ) : null}
    </Card>
  );
}

function DetailsDialog({
  close,
  create,
  draft,
  isDefault,
  names,
  onDelete,
  onDone,
  timezones,
}: {
  close: () => void;
  create: boolean;
  draft: HoursDraft;
  isDefault: boolean;
  names: string[];
  onDelete: (() => void) | null;
  onDone: (draft: HoursDraft) => void;
  timezones: string[];
}) {
  const { t } = useI18n();
  const id = useId();
  const [value, setValue] = useState(draft);
  const [checked, setChecked] = useState(false);
  const problem = checked ? hoursProblems(value, names)?.name : undefined;
  const nameRef = useRef<HTMLInputElement>(null);
  return (
    <SetupDialog
      close={close}
      dirty={JSON.stringify(value) !== JSON.stringify(draft)}
      footer={(cancel) => (
        <>
          {onDelete ? (
            <Button data-start="" onClick={onDelete} variant="danger">
              {t("workspaceSetup.hours.delete")}
            </Button>
          ) : null}
          <Button onClick={cancel}>{t("common.actions.cancel")}</Button>
          <Button type="submit" variant="primary">
            {t(
              create
                ? "workspaceSetup.hours.setTimes"
                : "workspaceSetup.hours.done",
            )}
          </Button>
        </>
      )}
      onSubmit={() => {
        setChecked(true);
        if (hoursProblems(value, names)?.name) nameRef.current?.focus();
        else onDone({ ...value, name: value.name.trim() });
      }}
      title={t(
        create ? "workspaceSetup.hours.new" : "workspaceSetup.hours.details",
      )}
    >
      <div className={setup.field}>
        <label htmlFor={`${id}-name`}>{t("workspaceSetup.name.label")}</label>
        <input
          aria-describedby={problem ? `${id}-name-error` : undefined}
          aria-invalid={problem ? true : undefined}
          autoComplete="off"
          className={setup.control}
          data-modal-initial-focus
          dir="auto"
          id={`${id}-name`}
          maxLength={160}
          onChange={(event) => setValue({ ...value, name: event.target.value })}
          ref={nameRef}
          value={value.name}
        />
        {problem ? (
          <p className={setup.error} id={`${id}-name-error`}>
            {t(`workspaceSetup.name.${problem}`)}
          </p>
        ) : null}
      </div>
      <div className={setup.field}>
        <label htmlFor={`${id}-zone`}>
          {t("workspaceSetup.hours.timezone")}
        </label>
        <select
          className={setup.control}
          id={`${id}-zone`}
          onChange={(event) =>
            setValue({ ...value, timezone: event.target.value })
          }
          value={value.timezone}
        >
          {(timezones.includes(value.timezone)
            ? timezones
            : [value.timezone, ...timezones]
          ).map((zone) => (
            <option key={zone} value={zone}>
              {zone.replaceAll("_", " ")}
            </option>
          ))}
        </select>
      </div>
      {isDefault ? (
        <p>{t("workspaceSetup.hours.isDefault")}</p>
      ) : (
        <label className={setup.check}>
          <input
            checked={value.makeDefault}
            onChange={(event) =>
              setValue({ ...value, makeDefault: event.target.checked })
            }
            type="checkbox"
          />
          {t("workspaceSetup.hours.makeDefault")}
        </label>
      )}
    </SetupDialog>
  );
}

function DeleteDialog({
  busy,
  close,
  execute,
  notice,
  onDelete,
  refused,
  row,
}: {
  busy: boolean;
  close: () => void;
  execute: SetupScreenProps["execute"];
  notice: React.ReactNode;
  onDelete: () => void;
  refused: boolean;
  row: HoursRow;
}) {
  const { locale, t } = useI18n();
  const [targets, setTargets] = useState<string[]>([]);
  const inUse = row.used_by > 0;
  useEffect(() => {
    if (!inUse) return;
    const controller = new AbortController();
    // The names are a help only; without them the count still explains the refusal.
    listAll<TargetRow>(execute, "TARGET_LIST", { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted)
          setTargets(
            items
              .filter((item) => item.hours_id === row.id)
              .map((item) => item.name),
          );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [execute, inUse, row.id]);
  const blocked = row.default || inUse || refused;
  const others = row.used_by - targets.length;
  return (
    <SetupDialog
      busy={busy}
      close={close}
      footer={(cancel) => (
        <>
          <Button data-modal-initial-focus disabled={busy} onClick={cancel}>
            {t(blocked ? "common.actions.close" : "common.actions.cancel")}
          </Button>
          {blocked ? null : (
            <Button loading={busy} onClick={onDelete} variant="danger">
              {t("workspaceSetup.hours.delete")}
            </Button>
          )}
        </>
      )}
      title={t("workspaceSetup.hours.deleteTitle", { name: row.name })}
    >
      {refused ? null : notice}
      {row.default ? <p>{t("workspaceSetup.hours.deleteDefault")}</p> : null}
      {inUse ? (
        <>
          <p>{t("workspaceSetup.hours.deleteUsed")}</p>
          <ul className={styles.uses}>
            {targets.map((name) => (
              <li key={name}>
                {t("workspaceSetup.hours.usedByTarget", { name })}
              </li>
            ))}
            {others > 0 ? (
              <li>
                {t(
                  `workspaceSetup.hours.usedElsewhere.${pluralCategory(locale, others)}`,
                  { count: formatNumber(others, locale) },
                )}
              </li>
            ) : null}
          </ul>
        </>
      ) : null}
      {refused && !row.default && !inUse ? (
        <p>{t("workspaceSetup.hours.deleteRefused")}</p>
      ) : null}
      {blocked ? null : <p>{t("workspaceSetup.hours.deleteBody")}</p>}
    </SetupDialog>
  );
}

function HolidayDialog({
  close,
  current,
  holidays,
  onDone,
}: {
  close: () => void;
  current: Holiday | null;
  holidays: Holiday[];
  onDone: (holidays: Holiday[]) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [value, setValue] = useState(current ?? { date: "", name: "" });
  const [checked, setChecked] = useState(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const others = holidays.filter((item) => item !== current);
  const problem = !value.date
    ? "required"
    : others.some((item) => item.date === value.date)
      ? "taken"
      : null;
  return (
    <SetupDialog
      close={close}
      dirty={
        value.date !== (current?.date ?? "") ||
        value.name !== (current?.name ?? "")
      }
      footer={(cancel) => (
        <>
          {current ? (
            <Button
              data-start=""
              onClick={() => onDone(others)}
              variant="danger"
            >
              {t("workspaceSetup.holiday.remove")}
            </Button>
          ) : null}
          <Button onClick={cancel}>{t("common.actions.cancel")}</Button>
          <Button type="submit" variant="primary">
            {t(
              current
                ? "workspaceSetup.hours.done"
                : "workspaceSetup.holiday.addDay",
            )}
          </Button>
        </>
      )}
      onSubmit={() => {
        setChecked(true);
        if (problem) dateRef.current?.focus();
        else
          onDone(
            [...others, { date: value.date, name: value.name.trim() }].sort(
              (a, b) => a.date.localeCompare(b.date),
            ),
          );
      }}
      title={t(
        current ? "workspaceSetup.holiday.edit" : "workspaceSetup.holiday.new",
      )}
    >
      <div className={setup.field}>
        <label htmlFor={`${id}-name`}>{t("workspaceSetup.name.label")}</label>
        <input
          autoComplete="off"
          className={setup.control}
          data-modal-initial-focus
          dir="auto"
          id={`${id}-name`}
          maxLength={160}
          onChange={(event) => setValue({ ...value, name: event.target.value })}
          value={value.name}
        />
      </div>
      <div className={setup.field}>
        <label htmlFor={`${id}-date`}>{t("workspaceSetup.holiday.date")}</label>
        <input
          aria-describedby={checked && problem ? `${id}-date-error` : undefined}
          aria-invalid={checked && problem ? true : undefined}
          className={setup.control}
          id={`${id}-date`}
          max="2999-12-31"
          min="1000-01-01"
          onChange={(event) => setValue({ ...value, date: event.target.value })}
          ref={dateRef}
          type="date"
          value={value.date}
        />
        {checked && problem ? (
          <p className={setup.error} id={`${id}-date-error`}>
            {t(`workspaceSetup.holiday.${problem}`)}
          </p>
        ) : null}
      </div>
    </SetupDialog>
  );
}

function CopyDialog({
  close,
  day,
  onDone,
}: {
  close: () => void;
  day: WeekDay;
  onDone: (days: WeekDay[]) => void;
}) {
  const { locale, t } = useI18n();
  const [chosen, setChosen] = useState<WeekDay[]>([]);
  return (
    <SetupDialog
      close={close}
      footer={(cancel) => (
        <>
          <Button onClick={cancel}>{t("common.actions.cancel")}</Button>
          <Button
            disabled={chosen.length === 0}
            type="submit"
            variant="primary"
          >
            {t("workspaceSetup.week.copyDo")}
          </Button>
        </>
      )}
      onSubmit={() => onDone(chosen)}
      title={t("workspaceSetup.week.copyTitle", {
        day: formatDay(day, locale),
      })}
    >
      <div>
        {DISPLAY_DAYS.filter((item) => item !== day).map((item) => (
          <label className={setup.check} key={item}>
            <input
              checked={chosen.includes(item)}
              onChange={(event) =>
                setChosen(
                  event.target.checked
                    ? [...chosen, item]
                    : chosen.filter((other) => other !== item),
                )
              }
              type="checkbox"
            />
            {formatDay(item, locale)}
          </label>
        ))}
      </div>
    </SetupDialog>
  );
}
