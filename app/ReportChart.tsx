"use client";

import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { formatDateTime, formatNumber } from "../lib/i18n/format";
import type { ReportSummary } from "../lib/reports-contract";
import { useI18n } from "./I18nProvider";
import { axisTicks } from "./reports-model";
import styles from "./Reports.module.css";

const utc = (day: string) => `${day}T00:00:00Z`;

/** Received and answered conversations by day. Time runs in the reading direction. */
export function ReportChart({ days }: { days: ReportSummary["by_day"] }) {
  const { direction, locale, t } = useI18n();
  const [active, setActive] = useState<number | null>(null);
  const [focused, setFocused] = useState(false);
  const last = days.length - 1;
  const ticks = axisTicks(Math.max(...days.map((day) => day.received), 0));
  const top = ticks.at(-1)!;
  const x = (index: number) => ((index + 0.5) / days.length) * 100;
  const y = (value: number) => 100 - (value / top) * 100;
  const shortDay = (day: string) =>
    formatDateTime(utc(day), locale, {
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    });
  const line = (key: "received" | "answered") =>
    days
      .map((day, index) => `${index ? "L" : "M"}${x(index)} ${y(day[key])}`)
      .join("");
  const labelStep = Math.max(1, Math.ceil(last / 6));
  const shown = active === null ? null : days[Math.min(active, last)]!;
  const shownIndex = active === null ? 0 : Math.min(active, last);
  const valueText = (day: ReportSummary["by_day"][number]) =>
    t("reports.chart.value", {
      day: formatDateTime(utc(day.date), locale, {
        weekday: "long",
        day: "numeric",
        month: "long",
        timeZone: "UTC",
      }),
      received: formatNumber(day.received, locale),
      answered: formatNumber(day.answered, locale),
    });

  const point = (event: PointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    const start =
      direction === "rtl"
        ? box.right - event.clientX
        : event.clientX - box.left;
    const index = Math.floor((start / box.width) * days.length);
    setActive(Math.max(0, Math.min(last, index)));
  };
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const forward = direction === "rtl" ? "ArrowLeft" : "ArrowRight";
    const back = direction === "rtl" ? "ArrowRight" : "ArrowLeft";
    const current = active ?? last;
    const next =
      event.key === forward || event.key === "ArrowUp"
        ? current + 1
        : event.key === back || event.key === "ArrowDown"
          ? current - 1
          : event.key === "PageUp"
            ? current + 7
            : event.key === "PageDown"
              ? current - 7
              : event.key === "Home"
                ? 0
                : event.key === "End"
                  ? last
                  : null;
    if (next === null) return;
    event.preventDefault();
    setActive(Math.max(0, Math.min(last, next)));
  };

  return (
    <div className={styles.chart}>
      <ul className={styles.legend}>
        <li data-series="received">{t("reports.received")}</li>
        <li data-series="answered">{t("reports.answered")}</li>
      </ul>
      <div className={styles.plot}>
        <div aria-hidden="true" className={styles.yAxis}>
          {ticks.map((tick) => (
            <span key={tick} style={{ insetBlockStart: `${y(tick)}%` }}>
              {formatNumber(tick, locale)}
            </span>
          ))}
        </div>
        <svg
          aria-label={t("reports.chart.title")}
          className={styles.lines}
          preserveAspectRatio="none"
          role="img"
          viewBox="0 0 100 100"
        >
          <title>{t("reports.chart.title")}</title>
          <g
            transform={
              direction === "rtl" ? "matrix(-1 0 0 1 100 0)" : undefined
            }
          >
            {ticks.map((tick) => (
              <line
                className={styles.grid}
                key={tick}
                x1="0"
                x2="100"
                y1={y(tick)}
                y2={y(tick)}
              />
            ))}
            <path
              className={styles.area}
              d={`${line("received")}L${x(last)} 100L${x(0)} 100Z`}
            />
            <path
              className={styles.line}
              d={line("received")}
              data-series="received"
            />
            <path
              className={styles.line}
              d={line("answered")}
              data-series="answered"
            />
            {shown ? (
              <line
                className={styles.cursor}
                x1={x(shownIndex)}
                x2={x(shownIndex)}
                y1="0"
                y2="100"
              />
            ) : null}
          </g>
        </svg>
        {days.map((day, index) =>
          index === active || days.length <= 14
            ? (["received", "answered"] as const).map((key) => (
                <i
                  aria-hidden="true"
                  className={styles.point}
                  data-series={key}
                  key={`${day.date}-${key}`}
                  style={{
                    insetBlockStart: `${y(day[key])}%`,
                    insetInlineStart: `${x(index)}%`,
                  }}
                />
              ))
            : null,
        )}
        <div
          aria-label={t("reports.chart.day")}
          aria-valuemax={days.length}
          aria-valuemin={1}
          aria-valuenow={(active ?? last) + 1}
          aria-valuetext={valueText(days[active === null ? last : shownIndex]!)}
          className={styles.hit}
          onBlur={() => {
            setFocused(false);
            setActive(null);
          }}
          onFocus={() => {
            setFocused(true);
            setActive((value) => value ?? last);
          }}
          onKeyDown={move}
          onPointerDown={point}
          onPointerLeave={(event) => {
            if (event.pointerType === "mouse" && !focused) setActive(null);
          }}
          onPointerMove={point}
          role="slider"
          tabIndex={0}
        />
        {shown ? (
          <div
            aria-hidden="true"
            className={styles.tip}
            style={
              shownIndex > last / 2
                ? { insetInlineEnd: `${100 - x(shownIndex)}%` }
                : { insetInlineStart: `${x(shownIndex)}%` }
            }
          >
            <small>
              {formatDateTime(utc(shown.date), locale, {
                weekday: "short",
                day: "numeric",
                month: "short",
                timeZone: "UTC",
              })}
            </small>
            {(["received", "answered"] as const).map((key) => (
              <span data-series={key} key={key}>
                <b>{formatNumber(shown[key], locale)}</b>
                {t(`reports.${key}`)}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <div aria-hidden="true" className={styles.xAxis}>
        {days.map((day, index) =>
          index % labelStep ? null : (
            <span
              data-extra={(index / labelStep) % 2 ? "true" : undefined}
              key={day.date}
              style={{ insetInlineStart: `${x(index)}%` }}
            >
              {shortDay(day.date)}
            </span>
          ),
        )}
      </div>
    </div>
  );
}
