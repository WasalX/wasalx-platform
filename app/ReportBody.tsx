"use client";

import { useState, type ReactNode } from "react";
import { formatDateTime, formatNumber } from "../lib/i18n/format";
import { withinTarget, type ReportSummary } from "../lib/reports-contract";
import { Card, SectionHead } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { ReportChart } from "./ReportChart";
import { formatRating, formatShortDuration } from "./reports-model";
import styles from "./Reports.module.css";

const PEOPLE_SHOWN = 10;

export function NoValue() {
  const { t } = useI18n();
  return (
    <>
      <span aria-hidden="true">–</span>
      <span className="sr-only">{t("reports.noValue")}</span>
    </>
  );
}

function Duration({ seconds }: { seconds: number | null }) {
  const { locale } = useI18n();
  return seconds === null ? (
    <NoValue />
  ) : (
    <>{formatShortDuration(seconds, locale)}</>
  );
}

function Rating({ value }: { value: number | null }) {
  const { locale, t } = useI18n();
  return value === null ? (
    <NoValue />
  ) : (
    <>
      {t("reports.ratingOf", {
        rating: formatRating(value, locale),
        maximum: formatNumber(5, locale),
      })}
    </>
  );
}

function Bar({ share }: { share: number }) {
  return (
    <span aria-hidden="true" className={styles.bar}>
      <i style={{ inlineSize: `${Math.max(2, share * 100)}%` }} />
    </span>
  );
}

function Kpi({
  children,
  detail,
  label,
}: {
  children: ReactNode;
  detail?: string;
  label: string;
}) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {children}
        {detail ? <small>{detail}</small> : null}
      </dd>
    </div>
  );
}

export function ReportBody({ report }: { report: ReportSummary }) {
  const { locale, t } = useI18n();
  const [asTable, setAsTable] = useState(false);
  const [everyone, setEveryone] = useState(false);
  const { totals, top_tags: tags } = report;
  const within = withinTarget(totals);
  const number = (value: number) => formatNumber(value, locale);
  const slowest = Math.max(
    ...report.by_team.map((team) => team.first_reply_median_seconds ?? 0),
    1,
  );
  const people = everyone
    ? report.by_agent
    : report.by_agent.slice(0, PEOPLE_SHOWN);

  return (
    <>
      <Card aria-label={t("reports.totals")} flush>
        <dl className={styles.kpis}>
          <Kpi label={t("reports.conversations")}>
            {number(totals.conversations)}
          </Kpi>
          <Kpi label={t("reports.answered")}>{number(totals.answered)}</Kpi>
          <Kpi label={t("reports.closed")}>{number(totals.closed)}</Kpi>
          <Kpi label={t("reports.firstReply")}>
            <Duration seconds={totals.first_reply_median_seconds} />
          </Kpi>
          {within === null ? null : (
            <Kpi
              detail={t("reports.withTarget", {
                count: number(totals.first_replies_with_target!),
              })}
              label={t("reports.withinTarget")}
            >
              {formatNumber(within / 100, locale, { style: "percent" })}
            </Kpi>
          )}
          <Kpi label={t("reports.closeTime")}>
            <Duration seconds={totals.close_median_seconds} />
          </Kpi>
          <Kpi
            detail={
              totals.rating_count
                ? t("reports.ratingCount", {
                    count: number(totals.rating_count),
                  })
                : undefined
            }
            label={t("reports.rating")}
          >
            <Rating value={totals.rating_average} />
          </Kpi>
        </dl>
      </Card>

      <Card aria-labelledby="reports-by-day">
        <SectionHead
          action={
            <Button onClick={() => setAsTable((value) => !value)}>
              {t(asTable ? "reports.showChart" : "reports.showTable")}
            </Button>
          }
          id="reports-by-day"
          title={t("reports.byDay")}
        />
        {asTable ? (
          <table className={styles.table} data-compact="true">
            <thead>
              <tr>
                <th scope="col">{t("reports.day")}</th>
                <th scope="col">{t("reports.received")}</th>
                <th scope="col">{t("reports.answered")}</th>
                <th scope="col">{t("reports.closed")}</th>
              </tr>
            </thead>
            <tbody>
              {report.by_day.map((day) => (
                <tr key={day.date}>
                  <th scope="row">
                    {formatDateTime(`${day.date}T00:00:00Z`, locale, {
                      weekday: "short",
                      day: "numeric",
                      month: "short",
                      timeZone: "UTC",
                    })}
                  </th>
                  <td>{number(day.received)}</td>
                  <td>{number(day.answered)}</td>
                  <td>{number(day.closed)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <ReportChart days={report.by_day} />
        )}
      </Card>

      <div className={styles.columns}>
        <Card aria-labelledby="reports-by-team">
          <SectionHead id="reports-by-team" title={t("reports.byTeam")} />
          {report.by_team.length ? (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">{t("reports.team")}</th>
                  <th scope="col">{t("reports.conversations")}</th>
                  <th scope="col">{t("reports.firstReply")}</th>
                  <th scope="col">{t("reports.closed")}</th>
                </tr>
              </thead>
              <tbody>
                {report.by_team.map((team) => (
                  <tr key={team.id}>
                    <th scope="row">
                      <bdi>{team.name}</bdi>
                    </th>
                    <td data-label={t("reports.conversations")}>
                      {number(team.conversations)}
                    </td>
                    <td data-label={t("reports.firstReply")}>
                      <Duration seconds={team.first_reply_median_seconds} />
                      {team.first_reply_median_seconds === null ||
                      report.by_team.length < 2 ? null : (
                        <Bar
                          share={team.first_reply_median_seconds / slowest}
                        />
                      )}
                    </td>
                    <td data-label={t("reports.closed")}>
                      {number(team.closed)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className={styles.note}>{t("reports.noTeams")}</p>
          )}
        </Card>

        {tags ? (
          <Card aria-labelledby="reports-top-tags">
            <SectionHead id="reports-top-tags" title={t("reports.topTags")} />
            {tags.length ? (
              <table
                className={`${styles.table} ${styles.tags}`}
                data-compact="true"
              >
                <thead>
                  <tr>
                    <th scope="col">{t("reports.tag")}</th>
                    <th scope="col">{t("reports.conversations")}</th>
                  </tr>
                </thead>
                <tbody>
                  {tags.map((tag) => (
                    <tr key={tag.name}>
                      <th scope="row">
                        <bdi>{tag.name}</bdi>
                        <Bar
                          share={tag.conversations / tags[0].conversations}
                        />
                      </th>
                      <td>{number(tag.conversations)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className={styles.note}>{t("reports.noTags")}</p>
            )}
          </Card>
        ) : null}

        <Card aria-labelledby="reports-by-person">
          <SectionHead id="reports-by-person" title={t("reports.byPerson")} />
          {people.length ? (
            <table className={styles.table}>
              <thead>
                <tr>
                  <th scope="col">{t("reports.person")}</th>
                  <th scope="col">{t("reports.replies")}</th>
                  <th scope="col">{t("reports.closed")}</th>
                  <th scope="col">{t("reports.rating")}</th>
                </tr>
              </thead>
              <tbody>
                {people.map((person) => (
                  <tr key={person.id}>
                    <th scope="row">
                      <bdi>{person.name}</bdi>
                    </th>
                    <td data-label={t("reports.replies")}>
                      {number(person.replies)}
                    </td>
                    <td data-label={t("reports.closed")}>
                      {number(person.closed)}
                    </td>
                    <td data-label={t("reports.rating")}>
                      <Rating value={person.rating_average} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className={styles.note}>{t("reports.noPeople")}</p>
          )}
          {report.by_agent.length > PEOPLE_SHOWN ? (
            <Button onClick={() => setEveryone((value) => !value)}>
              {everyone
                ? t("reports.showLess")
                : t("reports.showAll", {
                    count: number(report.by_agent.length),
                  })}
            </Button>
          ) : null}
        </Card>
      </div>
    </>
  );
}
