"use client";

import { useCallback, useRef, useState } from "react";
import {
  checkRating,
  ratingDelays,
  teamChoice,
  type RatingForm,
  type SetupProblems,
} from "../../lib/conversation-setup.ts";
import { formatDuration, formatNumber } from "../../lib/i18n/format.ts";
import type { RatingSettings } from "../../lib/reports-contract.ts";
import { Button } from "../design-system/primitives";
import { Card, Segmented } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { PageActions } from "../PageActions";
import {
  ConflictNotice,
  focusFirstProblem,
  MessagePreview,
  SetupContent,
  SetupField,
  SetupStatus,
  SetupSwitch,
  TeamPicker,
  useTeamNames,
  type SetupConflict,
} from "./conversation-setup-ui";
import {
  useConversationSetup,
  useSetupLoad,
  useSetupTeams,
} from "./use-conversation-setup";
import type { SetupScreenProps } from "./workspace-executor";
import styles from "./ConversationSetup.module.css";

const ratingForm = (settings: RatingSettings): RatingForm => ({
  enabled: settings.enabled,
  question_en: settings.question_en,
  question_ar: settings.question_ar,
  delay_minutes: settings.delay_minutes,
  teams: teamChoice(settings.team_ids),
});
const same = (one: RatingForm, other: RatingForm) =>
  JSON.stringify(one) === JSON.stringify(other);

export function CustomerRating({ execute, recoveryScope }: SetupScreenProps) {
  const { locale, t } = useI18n();
  /** The person's edits and the settings they started from; null while nothing is changed. */
  const [draft, setDraft] = useState<{
    base: RatingSettings;
    form: RatingForm;
  } | null>(null);
  const [problems, setProblems] = useState<SetupProblems>({});
  const [checked, setChecked] = useState(false);
  const [conflict, setConflict] =
    useState<SetupConflict<RatingSettings> | null>(null);
  const [reading, setReading] = useState(false);
  const [language, setLanguage] = useState<"en" | "ar">(locale);
  const form = useRef<HTMLDivElement>(null);
  const teams = useSetupTeams(execute);
  const teamNames = useTeamNames(teams.data);
  const settings = useSetupLoad(
    useCallback(
      (signal: AbortSignal) =>
        execute<RatingSettings>("RATING_SHOW", {}, signal),
      [execute],
    ),
    draft === null,
  );
  const reset = () => {
    setDraft(null);
    setProblems({});
    setChecked(false);
    setConflict(null);
  };
  const setup = useConversationSetup({
    area: "rating",
    execute,
    onApplied: () => {
      reset();
      void settings.reload();
    },
    // The version check refuses a late original, so the current settings are answer enough.
    onNoReceipt: async () => {
      const latest = await settings.reload();
      if (!latest) return false;
      setDraft((current) =>
        current && !same(current.form, ratingForm(latest))
          ? { ...current, base: latest }
          : null,
      );
      return true;
    },
    recoveryScope,
  });

  const delay = (minutes: number) =>
    minutes
      ? t("conversationSetup.rating.after", {
          time: formatDuration(minutes * 60, locale),
        })
      : t("conversationSetup.rating.immediately");
  const readLatest = async () => {
    setReading(true);
    const latest = await settings.reload();
    setReading(false);
    setConflict({ kind: "changed", latest });
  };
  const locked = setup.blocked || reading;

  return (
    <div
      className={styles.screen}
      data-unsaved={draft !== null || undefined}
      ref={form}
    >
      <SetupStatus setup={setup} tab="rating" />
      <ConflictNotice
        busy={reading}
        conflict={conflict}
        onKeep={(latest) => {
          setDraft((current) => current && { ...current, base: latest });
          setConflict(null);
        }}
        onLatest={(latest) => (latest ? reset() : void readLatest())}
      />
      <SetupContent source={settings}>
        {(data) => {
          const base = draft?.base ?? data;
          const value = draft?.form ?? ratingForm(data);
          const change = (part: Partial<RatingForm>) => {
            const next = { ...value, ...part };
            setup.dismiss();
            setDraft(
              same(next, ratingForm(base)) ? null : { base, form: next },
            );
            if (checked) setProblems(checkRating(next));
          };
          const save = async () => {
            const found = checkRating(value);
            setChecked(true);
            setProblems(found);
            if (Object.keys(found).length) {
              focusFirstProblem(form.current);
              return;
            }
            setConflict(null);
            const { teams: chosen, ...rest } = value;
            const outcome = await setup.run("RATING_SAVE", {
              ...rest,
              question_en: rest.question_en.trim(),
              question_ar: rest.question_ar.trim(),
              team_ids: chosen ?? [],
              expected_version: base.version,
            });
            if (outcome === "conflict") await readLatest();
          };
          const preview = (
            <Card className={styles.previewCard}>
              <Segmented
                label={t("conversationSetup.preview")}
                onChange={setLanguage}
                options={[
                  { label: t("conversationSetup.language.en"), value: "en" },
                  { label: t("conversationSetup.language.ar"), value: "ar" },
                ]}
                value={language}
              />
              <MessagePreview
                answer={formatNumber(5, language)}
                body={language === "ar" ? value.question_ar : value.question_en}
                language={language}
              />
            </Card>
          );
          if (!data.can_manage)
            return (
              <div className={styles.rating}>
                <Card>
                  <dl className={styles.facts}>
                    <div>
                      <dt>{t("conversationSetup.rating.enabled")}</dt>
                      <dd>
                        {t(
                          data.enabled
                            ? "conversationSetup.on"
                            : "conversationSetup.off",
                        )}
                      </dd>
                    </div>
                    <div>
                      <dt>{t("conversationSetup.rating.when")}</dt>
                      <dd>{delay(data.delay_minutes)}</dd>
                    </div>
                    <div>
                      <dt>{t("conversationSetup.teams.label")}</dt>
                      <dd>
                        <bdi>{teamNames(data.team_ids)}</bdi>
                      </dd>
                    </div>
                  </dl>
                </Card>
                {preview}
              </div>
            );
          const delays = [
            ...new Set([...ratingDelays, value.delay_minutes]),
          ].sort((one, other) => one - other);
          return (
            <div className={styles.rating}>
              <PageActions>
                <Button
                  disabled={draft === null || locked || conflict !== null}
                  loading={setup.busy && !setup.pending}
                  onClick={() => void save()}
                  variant="primary"
                >
                  {t("common.actions.save")}
                </Button>
              </PageActions>
              <Card>
                <fieldset className={styles.fields} disabled={locked}>
                  <SetupSwitch
                    checked={value.enabled}
                    label={t("conversationSetup.rating.enabled")}
                    onChange={(enabled) => change({ enabled })}
                  />
                  {(["en", "ar"] as const).map((code) => (
                    <SetupField
                      key={code}
                      label={t(`conversationSetup.rating.question.${code}`)}
                      problem={problems[`question_${code}`]}
                    >
                      {(attributes) => (
                        <textarea
                          {...attributes}
                          dir={code === "ar" ? "rtl" : "ltr"}
                          lang={code}
                          onChange={(event) =>
                            // The question is one paragraph; the server refuses line breaks.
                            change({
                              [`question_${code}`]: event.target.value.replace(
                                /\s*\n\s*/gu,
                                " ",
                              ),
                            })
                          }
                          onFocus={() => setLanguage(code)}
                          rows={2}
                          value={value[`question_${code}`]}
                        />
                      )}
                    </SetupField>
                  ))}
                  <SetupField label={t("conversationSetup.rating.when")}>
                    {(attributes) => (
                      <select
                        {...attributes}
                        onChange={(event) =>
                          change({ delay_minutes: Number(event.target.value) })
                        }
                        value={value.delay_minutes}
                      >
                        {delays.map((minutes) => (
                          <option key={minutes} value={minutes}>
                            {delay(minutes)}
                          </option>
                        ))}
                      </select>
                    )}
                  </SetupField>
                  <TeamPicker
                    onChange={(chosen) => change({ teams: chosen })}
                    problem={problems.teams}
                    source={teams}
                    value={value.teams}
                  />
                </fieldset>
              </Card>
              {preview}
            </div>
          );
        }}
      </SetupContent>
    </div>
  );
}
