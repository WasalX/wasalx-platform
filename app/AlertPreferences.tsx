"use client";

import { useEffect, useState } from "react";
import type { AlertPreference } from "../lib/notifications";
import styles from "./AccountPanel.module.css";
import { Card, SectionHead } from "./design-system/kit";
import { useI18n } from "./I18nProvider";

const channels = ["inApp", "email"] as const;

/** Each person's own choice of alerts. Hidden where alerts are not stored. */
export function AlertPreferences({
  mutationHeaders,
}: {
  mutationHeaders: Record<string, string>;
}) {
  const { locale, t } = useI18n();
  const [preferences, setPreferences] = useState<AlertPreference[] | null>(
    null,
  );
  const [saving, setSaving] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const response = await fetch("/api/notifications/preferences", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (!response.ok) return;
      const body = (await response.json()) as {
        preferences: AlertPreference[] | null;
      };
      if (!controller.signal.aborted) setPreferences(body.preferences);
    })().catch(() => undefined);
    return () => controller.abort();
  }, []);

  if (!preferences?.length) return null;

  const toggle = async (
    preference: AlertPreference,
    channel: (typeof channels)[number],
  ) => {
    if (saving) return;
    const { kind } = preference;
    const next = { ...preference, [channel]: !preference[channel] };
    const show = (value: AlertPreference) =>
      setPreferences(
        (current) =>
          current?.map((entry) => (entry.kind === kind ? value : entry)) ??
          null,
      );
    setSaving(kind);
    setFailed(null);
    show(next);
    try {
      const response = await fetch("/api/notifications/preferences", {
        method: "PUT",
        headers: mutationHeaders,
        body: JSON.stringify({ kind, inApp: next.inApp, email: next.email }),
      });
      if (!response.ok) throw new Error("The choice was not saved");
    } catch {
      show(preference);
      setFailed(kind);
    } finally {
      setSaving(null);
    }
  };

  return (
    <Card aria-labelledby="account-alerts" className={styles.alerts}>
      <SectionHead id="account-alerts" title={t("alerts.title")} />
      <p className={styles.hint}>{t("alerts.hint")}</p>
      {preferences.map((preference, index) => (
        <div
          aria-labelledby={`alert-${index}`}
          className={styles.alert}
          key={preference.kind}
          role="group"
        >
          <span id={`alert-${index}`}>{preference.label[locale]}</span>
          <div className={styles.channels}>
            {channels.map((channel) => (
              <span className={styles.channel} key={channel}>
                <span id={`alert-${index}-${channel}`}>
                  {t(`alerts.${channel}`)}
                </span>
                <button
                  aria-busy={saving === preference.kind || undefined}
                  aria-checked={preference[channel]}
                  aria-describedby={
                    failed === preference.kind
                      ? `alert-${index}-problem`
                      : undefined
                  }
                  aria-disabled={saving !== null || undefined}
                  aria-labelledby={`alert-${index} alert-${index}-${channel}`}
                  className={styles.switch}
                  onClick={() => void toggle(preference, channel)}
                  role="switch"
                  type="button"
                >
                  <span aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
          {failed === preference.kind ? (
            <div className={styles.problem}>
              <p id={`alert-${index}-problem`} role="alert">
                {t("alerts.failed")}
              </p>
            </div>
          ) : null}
        </div>
      ))}
    </Card>
  );
}
