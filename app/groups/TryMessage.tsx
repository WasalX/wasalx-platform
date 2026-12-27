"use client";

import { useId, useRef, useState } from "react";
import {
  createLatestRequestFence,
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import type { RuleTestResult } from "../../lib/rule-test-contract";
import { formatNumber } from "../../lib/i18n/format.ts";
import { Tag } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import { apiError } from "../tenant-ui";
import type { GroupRule } from "./model";
import {
  exampleReference,
  markReferences,
  previewReply,
  tryOutcome,
} from "./try-message";
import styles from "./GroupSetup.module.css";

/** Checks a message against the chosen rule. Nothing reaches WhatsApp and no case opens. */
export function TryMessage({
  limit,
  mutationHeaders,
  reply,
  rules,
  team,
}: {
  limit: number;
  mutationHeaders: Record<string, string>;
  reply: string;
  rules: GroupRule[] | null;
  team: string;
}) {
  const { locale, t } = useI18n();
  const id = useId();
  const enabled = (rules ?? []).filter((rule) => rule.enabled !== false);
  const example = enabled.map(exampleReference).find(Boolean) ?? null;
  const withReference = example
    ? t(
        example.atStart
          ? "groupSetup.try.sampleStart"
          : "groupSetup.try.sampleWith",
        { reference: example.reference },
      )
    : "";
  const [typed, setTyped] = useState<string | null>(null);
  const message = typed ?? withReference;
  const [result, setResult] = useState<RuleTestResult | null>(null);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fence = useRef(createLatestRequestFence());

  const run = async (text: string) => {
    if (!enabled.length || !text.trim()) return;
    const request = fence.current.begin();
    setTesting(true);
    setError(null);
    try {
      const response = await fetch("/api/rules/test", {
        method: "POST",
        headers: {
          ...mutationHeaders,
          "idempotency-key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          message: text,
          sender: "customer",
          rules: enabled,
        }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const next = (await response.json()) as RuleTestResult;
      if (fence.current.isCurrent(request)) setResult(next);
    } catch (problem) {
      if (!fence.current.isCurrent(request)) return;
      setResult(null);
      setError(operatorFailureMessage(problem, t("groupSetup.try.failed")));
    } finally {
      if (fence.current.isCurrent(request)) setTesting(false);
    }
  };
  const edit = (text: string) => {
    fence.current.invalidate();
    setTyped(text);
    setResult(null);
    setTesting(false);
    setError(null);
  };
  const outcome = result ? tryOutcome(result.matches.length, limit) : null;

  return (
    <section className={styles.try} aria-labelledby={`${id}-title`}>
      <div className={styles.tryHead}>
        <h3 id={`${id}-title`}>{t("groupSetup.try.title")}</h3>
        <Tag icon="eye">{t("groupSetup.try.notSent")}</Tag>
      </div>
      <div className={styles.tryWall}>
        {result ? (
          <>
            <p className={styles.bubble} dir="auto">
              {markReferences(result.normalized, result.highlights).map(
                (part, index) =>
                  part.found ? (
                    <mark key={index}>
                      <bdi>{part.text}</bdi>
                    </mark>
                  ) : (
                    part.text
                  ),
              )}
            </p>
            {outcome === "opens" && reply.trim() ? (
              <p className={styles.reply} dir="auto">
                {previewReply(
                  reply,
                  result.matches.length,
                  t("groupSetup.try.caseNumber"),
                )}
              </p>
            ) : null}
          </>
        ) : null}
        <div className={styles.outcome} role="status">
          {outcome ? (
            <>
              <span
                aria-hidden="true"
                data-hue={
                  outcome === "opens"
                    ? "teal"
                    : outcome === "review"
                      ? "amber"
                      : "gray"
                }
              >
                <MarketingIcon
                  name={
                    outcome === "opens"
                      ? "check"
                      : outcome === "review"
                        ? "alert"
                        : "message"
                  }
                />
              </span>
              <span>
                <b>
                  {t(
                    outcome === "opens" && result!.matches.length > 1
                      ? "groupSetup.try.opensMany"
                      : `groupSetup.try.${outcome}`,
                    { count: formatNumber(result!.matches.length, locale) },
                  )}
                </b>
                <small>
                  {outcome === "opens"
                    ? team
                      ? t("groupSetup.try.forTeam", { team })
                      : t("groupSetup.try.noTeam")
                    : t(`groupSetup.try.${outcome}Detail`, {
                        limit: formatNumber(limit, locale),
                      })}
                </small>
              </span>
            </>
          ) : testing ? (
            <small>{t("groupSetup.try.checking")}</small>
          ) : !enabled.length ? (
            <small>
              {t(
                rules === null
                  ? "groupSetup.try.unavailable"
                  : "groupSetup.try.chooseRule",
              )}
            </small>
          ) : null}
        </div>
        {error ? (
          <p className="danger-text" role="alert">
            {error}
          </p>
        ) : null}
      </div>
      <div className={styles.tryForm}>
        <label className="sr-only" htmlFor={`${id}-message`}>
          {t("groupSetup.try.message")}
        </label>
        <input
          dir={message ? "auto" : undefined}
          disabled={!enabled.length}
          id={`${id}-message`}
          maxLength={2000}
          placeholder={t("groupSetup.try.message")}
          value={message}
          onChange={(event) => edit(event.target.value)}
          onKeyDown={(event) => {
            // The field sits inside the settings form; Enter checks the message and never saves.
            if (event.key !== "Enter") return;
            event.preventDefault();
            void run(message);
          }}
        />
        <button
          type="button"
          className="button primary"
          disabled={!enabled.length || testing || !message.trim()}
          onClick={() => void run(message)}
        >
          {t("groupSetup.try.run")}
        </button>
        <div>
          <button
            type="button"
            className="button secondary"
            disabled={!withReference || testing}
            onClick={() => {
              edit(withReference);
              void run(withReference);
            }}
          >
            {t("groupSetup.try.with")}
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={!enabled.length || testing}
            onClick={() => {
              const text = t("groupSetup.try.sampleWithout");
              edit(text);
              void run(text);
            }}
          >
            {t("groupSetup.try.without")}
          </button>
        </div>
      </div>
    </section>
  );
}
