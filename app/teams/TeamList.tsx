"use client";

import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { Avatar, Card, EmptyNote, hueFor } from "../design-system/kit";
import { formatInitials, formatNumber } from "../../lib/i18n/format";
import type { Team } from "./access";
import type { TeamFacts } from "./use-team-facts";
import styles from "./AdminPages.module.css";

const FACES = 4;

export function TeamList({
  disabled,
  facts,
  onOpen,
  teams,
}: {
  disabled: boolean;
  facts: TeamFacts;
  onOpen: (id: string) => void;
  teams: Team[];
}) {
  const { locale, t } = useI18n();
  if (!teams.length)
    return (
      <Card>
        <EmptyNote icon="people" title={t("teamsAdmin.empty")} />
      </Card>
    );
  const showEmail = facts.emails !== null;
  const showOpen = facts.open !== null;
  return (
    <Card className={styles.listCard} flush>
      <div aria-hidden="true" className={styles.head}>
        <span className={styles.main}>{t("teams.team")}</span>
        <span className={styles.cell}>{t("teams.people")}</span>
        {showEmail ? (
          <span className={`${styles.cell} ${styles.wide}`}>
            {t("teams.email")}
          </span>
        ) : null}
        {showOpen ? (
          <span className={`${styles.cell} ${styles.narrow}`}>
            {t("teams.open")}
          </span>
        ) : null}
        <span className={styles.cell}>{t("teams.status")}</span>
      </div>
      <ul className={styles.list} role="list">
        {teams.map((team) => {
          const people = facts.people[team.id];
          const hours = facts.hours?.[team.id];
          return (
            <li
              className={styles.line}
              data-off={!team.active || undefined}
              key={team.id}
            >
              <span className={styles.main}>
                <button
                  className={styles.name}
                  data-team={team.id}
                  disabled={disabled}
                  onClick={() => onOpen(team.id)}
                  type="button"
                >
                  <i
                    aria-hidden="true"
                    className={styles.dot}
                    data-hue={hueFor(team.name)}
                  />
                  <bdi>{team.name}</bdi>
                </button>
                {hours ? (
                  <small>
                    <bdi>{hours}</bdi>
                  </small>
                ) : null}
              </span>
              <span className={styles.cell}>
                {people?.names.length ? (
                  <span
                    aria-label={people.names.join(", ")}
                    className={styles.faces}
                    role="img"
                  >
                    {people.names.slice(0, FACES).map((name, index) => (
                      <Avatar
                        initials={formatInitials(name, locale)}
                        key={index}
                        name={name}
                        size="small"
                      />
                    ))}
                    {people.names.length > FACES || people.more ? (
                      <small>
                        {people.names.length > FACES
                          ? t("teams.morePeople", {
                              count: formatNumber(
                                people.names.length - FACES,
                                locale,
                              ),
                            })
                          : "…"}
                      </small>
                    ) : null}
                  </span>
                ) : people && !people.more ? (
                  <span className={styles.warn}>
                    <MarketingIcon name="alert" />
                    {t("teams.noPeople")}
                  </span>
                ) : null}
              </span>
              {showEmail ? (
                <span
                  className={`${styles.cell} ${styles.wide} ${styles.email}`}
                >
                  {facts.emails?.[team.id]?.map((email) => (
                    <bdi dir="ltr" key={email}>
                      {email}
                    </bdi>
                  ))}
                </span>
              ) : null}
              {showOpen ? (
                <span
                  className={`${styles.cell} ${styles.narrow}`}
                  data-label={
                    facts.open?.[team.id] === undefined
                      ? undefined
                      : t("teams.open")
                  }
                >
                  {facts.open?.[team.id] === undefined
                    ? null
                    : formatNumber(facts.open[team.id]!, locale)}
                </span>
              ) : null}
              <span className={styles.cell}>
                {team.active ? (
                  <span className={styles.ok}>
                    <MarketingIcon name="check" />
                    {t("teamsAdmin.active")}
                  </span>
                ) : (
                  <span className={styles.plain}>
                    {t("teamsAdmin.archived")}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
