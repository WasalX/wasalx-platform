"use client";
import { useRef, type RefObject } from "react";
import type { SimpleAccess, Team } from "../teams/access.ts";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { ACCESS_OPTIONS, NO_PICK, type TeamPick } from "./team-choices.ts";
import styles from "./People.module.css";

/** What the server keeps for one invitation. */
const TEAM_LIMIT = 20;

/** The support teams an invited person joins: one line for each, then a way to add another. */
export function InviteTeams({
  teams,
  picks,
  invalid,
  selectRef,
  onChange,
}: {
  /** Undefined while reading. */
  teams: Team[] | undefined;
  picks: TeamPick[];
  invalid: boolean;
  /** The first team, which gets the focus when the server refuses the choice. */
  selectRef: RefObject<HTMLSelectElement | null>;
  onChange: (picks: TeamPick[]) => void;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLFieldSetElement>(null);
  const change = (index: number, value: Partial<TeamPick>) =>
    onChange(
      picks.map((pick, at) => (at === index ? { ...pick, ...value } : pick)),
    );
  const canAdd =
    teams &&
    picks.every((pick) => pick.teamId) &&
    picks.length < Math.min(teams.length, TEAM_LIMIT);
  return (
    <fieldset
      aria-describedby={invalid ? "invite-teams-error" : undefined}
      className={styles.inviteTeams}
      ref={list}
    >
      <legend>
        {t("teamsAdmin.title")} <small>{t("tenant.team.optional")}</small>
      </legend>
      {picks.map((pick, index) => {
        const team = teams?.find((item) => item.id === pick.teamId);
        return (
          <div
            className={`team-dialog-grid ${styles.inviteTeam}`}
            data-chosen={team ? true : undefined}
            key={index}
          >
            <label>
              <span className="sr-only">{t("teams.team")}</span>
              <select
                aria-invalid={invalid || undefined}
                disabled={!teams}
                ref={index === 0 ? selectRef : undefined}
                onChange={(event) =>
                  change(index, { teamId: event.target.value })
                }
                value={pick.teamId}
              >
                <option value="">
                  {t(teams ? "people.invite.noTeam" : "teamsAdmin.loading")}
                </option>
                {teams
                  ?.filter(
                    (item) =>
                      item.id === pick.teamId ||
                      !picks.some((other) => other.teamId === item.id),
                  )
                  .map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
              </select>
            </label>
            {team ? (
              <label>
                <span className="sr-only">
                  {t("people.invite.accessIn", { team: team.name })}
                </span>
                <AccessSelect
                  onChange={(access) => change(index, { access })}
                  value={pick.access}
                />
              </label>
            ) : null}
          </div>
        );
      })}
      {invalid ? (
        <small className="field-error" id="invite-teams-error">
          {t("people.invite.teamsRejected")}
        </small>
      ) : null}
      {canAdd ? (
        <button
          className={`wx-button ${styles.addTeam}`}
          onClick={() => {
            onChange([...picks, NO_PICK]);
            // The button goes away until the new line has a team, so focus moves to that line.
            requestAnimationFrame(() =>
              list.current
                ?.querySelector<HTMLElement>(":scope > div:last-of-type select")
                ?.focus(),
            );
          }}
          type="button"
        >
          <MarketingIcon name="plus" />
          <span>{t("people.invite.anotherTeam")}</span>
        </button>
      ) : null}
    </fieldset>
  );
}

export function AccessSelect({
  disabled,
  id,
  onChange,
  value,
}: {
  disabled?: boolean;
  id?: string;
  onChange: (access: SimpleAccess) => void;
  value: SimpleAccess;
}) {
  const { t } = useI18n();
  return (
    <select
      disabled={disabled}
      id={id}
      onChange={(event) => onChange(event.target.value as SimpleAccess)}
      value={value}
    >
      {ACCESS_OPTIONS.map((option) => (
        <option key={option.value} value={option.value}>
          {t(option.label)}
        </option>
      ))}
    </select>
  );
}
