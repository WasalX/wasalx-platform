import type { ReactNode } from "react";
import { formatNumber } from "../../lib/i18n/format.ts";
import type { Locale } from "../../lib/i18n/locales.ts";
import styles from "./Settings.module.css";

/** One saved value: name at the start, value at the end. Lives in a description list. */
export function Fact({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) {
  return (
    <div className={styles.fact}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** One on or off choice. */
export function SwitchRow({
  disabled = false,
  hint,
  label,
  on,
  toggle,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  on: boolean;
  toggle: () => void;
}) {
  return (
    <div className={styles.fact}>
      <span>
        {label}
        {hint ? <small>{hint}</small> : null}
      </span>
      <button
        aria-label={label}
        aria-pressed={on}
        className={`switch ${on ? "on" : ""}`}
        disabled={disabled}
        onClick={toggle}
        type="button"
      >
        <span />
      </button>
    </div>
  );
}

const unit = (
  value: number,
  name: "minute" | "hour" | "day" | "year",
  locale: Locale,
) =>
  formatNumber(value, locale, {
    style: "unit",
    unit: name,
    unitDisplay: "long",
  });

export function formatRetention(days: number, locale: Locale) {
  return days > 0 && days % 365 === 0
    ? unit(days / 365, "year", locale)
    : unit(days, "day", locale);
}

export function formatHours(hours: number, locale: Locale) {
  return hours > 24 && hours % 24 === 0
    ? unit(hours / 24, "day", locale)
    : unit(hours, "hour", locale);
}

export function formatMinutes(minutes: number, locale: Locale) {
  return minutes >= 60 && minutes % 60 === 0
    ? unit(minutes / 60, "hour", locale)
    : unit(minutes, "minute", locale);
}
