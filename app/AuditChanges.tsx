"use client";
import { memo } from "react";
import { useI18n } from "./I18nProvider";

type Values = Record<string, unknown>;

const asValues = (value: unknown): Values =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Values)
    : {};

const shown = (value: unknown) =>
  value === undefined || value === null || value === ""
    ? "–"
    : typeof value === "object"
      ? JSON.stringify(value)
      : String(value);

/** The fields an event recorded, as old and new values where both are known. */
export function auditChanges(previous: unknown, next: unknown) {
  const before = asValues(previous);
  const after = asValues(next);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map((field) => ({
      field,
      before: Object.hasOwn(before, field) ? shown(before[field]) : undefined,
      after: Object.hasOwn(after, field) ? shown(after[field]) : undefined,
    }))
    .filter((change) => change.before !== change.after);
}

export const AuditChanges = memo(function AuditChanges({
  changes,
}: {
  changes: ReturnType<typeof auditChanges>;
}) {
  const { t } = useI18n();
  return (
    <>
      {changes.map(({ field, before, after }) => (
        <div key={field}>
          <dt>
            <bdi dir="ltr">{field.replaceAll("_", " ")}</bdi>
          </dt>
          <dd>
            {before !== undefined ? (
              <>
                <span className="sr-only">{t("auditLog.before")} </span>
                <del>
                  <bdi>{before}</bdi>
                </del>
              </>
            ) : null}
            {before !== undefined && after !== undefined ? " " : null}
            {after !== undefined ? (
              <>
                {before !== undefined ? (
                  <span className="sr-only">{t("auditLog.after")} </span>
                ) : null}
                <bdi>{after}</bdi>
              </>
            ) : null}
          </dd>
        </div>
      ))}
    </>
  );
});
