"use client";

import { useId, type ReactNode } from "react";
import {
  replySegments,
  type SetupProblems,
  type TeamChoice,
} from "../../lib/conversation-setup.ts";
import { formatNumber } from "../../lib/i18n/format.ts";
import { Button } from "../design-system/primitives";
import { EmptyNote } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { InlineConfirmation } from "../ModalDialog";
import type {
  ConversationSetup,
  Loaded,
  SetupTeam,
} from "./use-conversation-setup";
import styles from "./ConversationSetup.module.css";

/** Result of the last change: saved, refused, or unknown with the way to find out. */
export function SetupStatus({
  setup,
  tab,
}: {
  setup: ConversationSetup;
  /** The settings tab to come back to after signing in again. */
  tab: "replies" | "tags" | "rating" | "targets";
}) {
  const { t } = useI18n();
  const { notice, pending, problem } = setup;
  return (
    <>
      {pending ? (
        <div className={styles.status} data-tone="warning" role="alert">
          <p>
            {t(
              setup.missing
                ? "conversationSetup.unknown.missing"
                : "conversationSetup.unknown.body",
            )}
          </p>
          <span className={styles.actions}>
            <Button loading={setup.busy} onClick={() => void setup.check()}>
              {t("conversationSetup.unknown.check")}
            </Button>
            {setup.missing ? (
              <Button disabled={setup.busy} onClick={() => void setup.cancel()}>
                {t("conversationSetup.unknown.cancel")}
              </Button>
            ) : null}
          </span>
        </div>
      ) : null}
      {problem ? (
        <div className={styles.status} data-tone="danger" role="alert">
          <p>{t(`conversationSetup.problem.${problem}`)}</p>
          {problem === "reauthenticate" ? (
            <a
              className="wx-button"
              href={`/auth/login?step_up=privileged&return_to=${encodeURIComponent(`/app?view=settings&tab=${tab}`)}`}
            >
              {t("conversationSetup.signIn")}
            </a>
          ) : null}
        </div>
      ) : null}
      {notice ? (
        <p className={styles.status} data-tone="success" role="status">
          {t(`conversationSetup.notice.${notice}`)}
        </p>
      ) : null}
    </>
  );
}

/** Loading, unavailable and denied states around a list. Data already on screen stays there. */
export function SetupContent<T>({
  children,
  source,
}: {
  children: (data: T) => ReactNode;
  source: Loaded<T>;
}) {
  const { t } = useI18n();
  const retry = (
    <Button loading={source.loading} onClick={() => void source.reload()}>
      {t("common.actions.retry")}
    </Button>
  );
  if (source.data === null) {
    if (source.failure === "denied")
      return (
        <EmptyNote icon="lock" title={t("conversationSetup.load.denied")} />
      );
    if (source.failure)
      return (
        <EmptyNote
          action={retry}
          icon="alert"
          title={t("conversationSetup.load.unavailable")}
        />
      );
    return (
      <p className={styles.loading} role="status">
        {t("conversationSetup.load.loading")}
      </p>
    );
  }
  return (
    <>
      {source.failure ? (
        <div className={styles.status} data-tone="danger" role="alert">
          <p>{t("conversationSetup.load.stale")}</p>
          {retry}
        </div>
      ) : null}
      {children(source.data)}
    </>
  );
}

export type SetupConflict<Row> =
  { kind: "changed"; latest: Row | null } | { kind: "gone" | "name" | "type" };

/** Someone else saved first. The draft stays until the person picks a version. */
export function ConflictNotice<Row>({
  busy,
  conflict,
  onKeep,
  onLatest,
}: {
  busy: boolean;
  conflict: SetupConflict<Row> | null;
  onKeep: (latest: Row) => void;
  /** Called without a row when the latest version still has to be read. */
  onLatest: (latest: Row | null) => void;
}) {
  const { t } = useI18n();
  if (!conflict) return null;
  const latest = conflict.kind === "changed" ? conflict.latest : null;
  return (
    <div className={styles.status} data-tone="warning" role="alert">
      <p>{t(`conversationSetup.conflict.${conflict.kind}`)}</p>
      {conflict.kind === "changed" ? (
        <span className={styles.actions}>
          <Button loading={busy} onClick={() => onLatest(latest)}>
            {t("conversationSetup.conflict.latest")}
          </Button>
          {latest ? (
            <Button disabled={busy} onClick={() => onKeep(latest)}>
              {t("conversationSetup.conflict.keep")}
            </Button>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

/** A refused save for a record: was it changed, deleted, or is the new value taken? */
export async function readConflict<Row extends { id: string; version: string }>(
  sent: { id: string; version: string } | null,
  read: () => Promise<Row[] | null>,
): Promise<SetupConflict<Row>> {
  if (!sent) return { kind: "name" };
  const rows = await read();
  if (!rows) return { kind: "changed", latest: null };
  const latest = rows.find((row) => row.id === sent.id);
  if (!latest) return { kind: "gone" };
  return latest.version === sent.version
    ? { kind: "name" }
    : { kind: "changed", latest };
}

type Problem = SetupProblems[keyof SetupProblems];

export function useProblemText() {
  const { locale, t } = useI18n();
  return (problem: Problem) =>
    problem
      ? t(`conversationSetup.field.${problem.problem}`, {
          limit: formatNumber(problem.limit ?? 0, locale),
        })
      : null;
}

/** Label, control and its error. The control receives the ids that tie them together. */
export function SetupField({
  children,
  label,
  problem,
}: {
  children: (attributes: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: true;
  }) => ReactNode;
  label: string;
  problem?: Problem;
}) {
  const id = useId();
  const text = useProblemText()(problem);
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {children({
        id,
        ...(text
          ? { "aria-describedby": `${id}-error`, "aria-invalid": true as const }
          : {}),
      })}
      {text ? (
        <p className={styles.fieldError} id={`${id}-error`}>
          {text}
        </p>
      ) : null}
    </div>
  );
}

export function focusFirstProblem(form: HTMLElement | null) {
  requestAnimationFrame(() =>
    form
      ?.querySelector<HTMLElement>('[aria-invalid="true"],[data-problem]')
      ?.focus(),
  );
}

export function SetupSwitch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className={styles.switchRow}>
      <span id={id}>{label}</span>
      <button
        aria-checked={checked}
        aria-labelledby={id}
        className={`switch${checked ? " on" : ""}`}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        role="switch"
        type="button"
      >
        <span />
      </button>
    </div>
  );
}

export function useTeamNames(teams: SetupTeam[] | null) {
  const { locale, t } = useI18n();
  return (ids: string[]) => {
    if (!ids.length) return t("conversationSetup.teams.all");
    const only =
      ids.length === 1 ? teams?.find((team) => team.id === ids[0]) : null;
    return (
      only?.name ??
      t("conversationSetup.teams.count", {
        count: formatNumber(ids.length, locale),
      })
    );
  };
}

export function TeamPicker({
  onChange,
  problem,
  source,
  value,
}: {
  onChange: (value: TeamChoice) => void;
  problem?: Problem;
  source: Loaded<SetupTeam[]>;
  value: TeamChoice;
}) {
  const { t } = useI18n();
  const id = useId();
  const text = problem ? t("conversationSetup.field.chooseTeam") : null;
  // An archived team stays listed while it is chosen, so it can be taken out.
  const teams = (source.data ?? []).filter(
    (team) => team.active || value?.includes(team.id),
  );
  return (
    <fieldset
      aria-describedby={text ? `${id}-error` : undefined}
      className={styles.teams}
    >
      <legend>{t("conversationSetup.teams.label")}</legend>
      <label>
        <input
          checked={value === null}
          name={id}
          onChange={() => onChange(null)}
          type="radio"
        />
        {t("conversationSetup.teams.all")}
      </label>
      <label>
        <input
          checked={value !== null}
          data-problem={text ? true : undefined}
          name={id}
          onChange={() => onChange([])}
          type="radio"
        />
        {t("conversationSetup.teams.some")}
      </label>
      {value !== null ? (
        <div className={styles.teamList}>
          {teams.map((team) => (
            <label key={team.id}>
              <input
                checked={value.includes(team.id)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...value, team.id]
                      : value.filter((other) => other !== team.id),
                  )
                }
                type="checkbox"
              />
              <bdi>{team.name}</bdi>
            </label>
          ))}
          {source.data === null ? (
            source.failure ? (
              <div className={styles.actions} role="alert">
                <span>{t("conversationSetup.teams.unavailable")}</span>
                <Button
                  loading={source.loading}
                  onClick={() => void source.reload()}
                >
                  {t("common.actions.retry")}
                </Button>
              </div>
            ) : (
              <p role="status">{t("conversationSetup.load.loading")}</p>
            )
          ) : !teams.length ? (
            <p>{t("conversationSetup.teams.none")}</p>
          ) : null}
        </div>
      ) : null}
      {text ? (
        <p className={styles.fieldError} id={`${id}-error`}>
          {text}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Messages as the customer sees them. Placeholders show what will stand there. */
export function MessagePreview({
  answer,
  body,
  language,
}: {
  answer?: string;
  body: string;
  language?: "en" | "ar";
}) {
  const { t } = useI18n();
  return (
    <div
      aria-label={t("conversationSetup.preview")}
      className={styles.wall}
      role="group"
    >
      <p
        className={styles.bubble}
        data-side="ours"
        dir={
          language === undefined ? "auto" : language === "ar" ? "rtl" : "ltr"
        }
        lang={language}
      >
        {body.trim()
          ? replySegments(body).map((segment, index) =>
              "text" in segment ? (
                segment.text
              ) : (
                <bdi className={styles.placeholder} key={index}>
                  {t(`conversationSetup.placeholder.${segment.placeholder}`)}
                </bdi>
              ),
            )
          : "…"}
      </p>
      {answer ? <p className={styles.bubble}>{answer}</p> : null}
    </div>
  );
}

export function EditorActions({
  dirty,
  locked,
  onCancel,
  onDelete,
  setup,
}: {
  dirty: boolean;
  locked: boolean;
  onCancel: () => void;
  onDelete?: () => void;
  setup: ConversationSetup;
}) {
  const { t } = useI18n();
  return (
    <footer className="modal-actions">
      {onDelete ? (
        <Button
          className={styles.delete}
          disabled={locked}
          onClick={onDelete}
          variant="danger"
        >
          {t("conversationSetup.delete")}
        </Button>
      ) : null}
      <Button disabled={setup.busy} onClick={onCancel}>
        {t("common.actions.cancel")}
      </Button>
      <Button
        disabled={locked || !dirty}
        loading={setup.busy && !setup.pending}
        type="submit"
        variant="primary"
      >
        {t("common.actions.save")}
      </Button>
    </footer>
  );
}

export function DeleteConfirmation({
  body,
  cancel,
  confirm,
  title,
}: {
  body: string;
  cancel: () => void;
  confirm: () => void;
  title: string;
}) {
  const { t } = useI18n();
  return (
    <InlineConfirmation
      aria-describedby="setup-delete-body"
      aria-labelledby="setup-delete-title"
      cancel={cancel}
      className={styles.confirm}
    >
      <strong id="setup-delete-title">{title}</strong>
      <p id="setup-delete-body">{body}</p>
      <span className={styles.actions}>
        <Button data-inline-confirm-initial-focus onClick={cancel}>
          {t("conversationSetup.keep")}
        </Button>
        <Button onClick={confirm} variant="danger">
          {t("conversationSetup.delete")}
        </Button>
      </span>
    </InlineConfirmation>
  );
}
