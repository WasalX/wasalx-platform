"use client";

import { useState } from "react";
import { botSupportTeamName } from "../../../lib/bot-conversations";
import { formatNumber } from "../../../lib/i18n/format";
import {
  advanceBotFlow,
  resolveBotEntryCommand,
  type BotFlowAdvance,
  type BotFlowDefinition,
  type BotFlowEffect,
  type BotFlowInput,
} from "../../../packages/core/src/bot-flow";
import { useI18n } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import { isolate, type Row, type SupportTeam } from "../shared";
import styles from "./editor.module.css";

type T = ReturnType<typeof useI18n>["t"];
type Bubble = {
  side: "bot" | "user" | "system";
  text: string;
  options?: { id: string; label: string }[];
};
type Session = {
  advance: BotFlowAdvance | null;
  bubbles: Bubble[];
  error: string | null;
  valuesError: string | null;
};

const EXAMPLE_VALUES = '{"message.text":"ORD-42","action.status":"shipped"}';

function exampleValues(definition: BotFlowDefinition, text: string) {
  const value = JSON.parse(text) as unknown;
  if (!value || Array.isArray(value) || typeof value !== "object")
    throw new Error();
  const parsed = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      String(item),
    ]),
  );
  for (const node of definition.nodes)
    if (node.type === "whatsapp_flow")
      parsed[`flow.${node.id}.token`] ??= `simulator-${node.id}`;
  return parsed;
}

function bubbleFor(
  effect: BotFlowEffect,
  t: T,
  supportTeams: SupportTeam[],
): Bubble | Bubble[] {
  switch (effect.type) {
    case "send_text":
      return { side: "bot", text: effect.text };
    case "send_media":
      return { side: "bot", text: effect.caption || t("bot.media.simulated") };
    case "send_choices":
      return { side: "bot", text: effect.prompt, options: effect.options };
    case "request_location":
      return { side: "bot", text: effect.prompt };
    case "send_location":
      return {
        side: "bot",
        text: t("bot.effect.location", {
          location: effect.name ?? `${effect.latitude}, ${effect.longitude}`,
        }),
      };
    case "send_template":
      return {
        side: "bot",
        text: t("bot.effect.template", {
          name: isolate(effect.templateName),
          text: effect.transcriptText,
        }),
      };
    case "send_whatsapp_flow":
      return {
        side: "bot",
        text: t("bot.effect.flow", {
          prompt: effect.prompt,
          button: effect.buttonLabel,
        }),
      };
    case "action":
      return {
        side: "system",
        text: t("bot.effect.action", { action: isolate(effect.actionId) }),
      };
    case "handoff": {
      const target =
        effect.target === "FIXED"
          ? t("bot.effect.team", {
              team: isolate(
                botSupportTeamName(
                  effect.zammadGroupId,
                  supportTeams,
                  t("bot.assignments.teamUnavailable"),
                ),
              ),
            })
          : effect.target === "CLIENT_ESCALATION"
            ? t("bot.effect.escalation")
            : t("bot.effect.primary");
      return [
        ...(effect.message
          ? [{ side: "bot" as const, text: effect.message }]
          : []),
        { side: "system", text: t("bot.effect.handoff", { target }) },
      ];
    }
    default:
      return { side: "system", text: t("bot.effect.resolved") };
  }
}

/** The bot as a customer sees it. Runs in the browser: nothing is sent and no tool is called. */
export function FlowSimulator({
  definition,
  supportTeams,
}: {
  definition: BotFlowDefinition;
  /** Kept for callers that already load the tools of the workspace. */
  actions?: Row[];
  supportTeams: SupportTeam[];
}) {
  const { locale, t } = useI18n();
  const [valuesText, setValuesText] = useState(EXAMPLE_VALUES);
  const [draft, setDraft] = useState("");
  const step = (
    session: Session,
    nodeId: string | undefined,
    input?: BotFlowInput,
  ): Session => {
    let values: Record<string, string>;
    try {
      values = exampleValues(definition, valuesText);
    } catch {
      return {
        ...session,
        error: null,
        valuesError: t("bot.simulator.valuesInvalid"),
      };
    }
    try {
      const entry = input
        ? resolveBotEntryCommand(definition, nodeId, input, values)
        : null;
      const advance = advanceBotFlow(
        definition,
        entry?.target ?? nodeId ?? definition.start,
        entry ? undefined : input,
        values,
      );
      return {
        advance,
        bubbles: [
          ...session.bubbles,
          ...advance.effects.flatMap((effect) =>
            bubbleFor(effect, t, supportTeams),
          ),
        ],
        error: null,
        valuesError: null,
      };
    } catch {
      return {
        ...session,
        error: t("bot.errors.simulation"),
        valuesError: null,
      };
    }
  };
  const begin = () =>
    step(
      {
        advance: null,
        bubbles: [{ side: "user", text: t("bots.try.hello") }],
        error: null,
        valuesError: null,
      },
      definition.start,
    );
  const [session, setSession] = useState(begin);
  const { advance, bubbles, error, valuesError } = session;
  const answer = (text: string, input: BotFlowInput) =>
    setSession((current) =>
      step(
        {
          ...current,
          bubbles: [...current.bubbles, { side: "user", text }],
        },
        current.advance?.currentNodeId,
        input,
      ),
    );
  const go = (nodeId: string) => setSession((current) => step(current, nodeId));
  const waiting = advance?.state === "WAITING";
  const current = definition.nodes.find(
    (node) => node.id === advance?.currentNodeId,
  );
  const action = advance?.effects.find((effect) => effect.type === "action");
  return (
    <section
      aria-labelledby="bot-simulator-title"
      className={`bot-simulator ${styles.try}`}
    >
      <div className={styles.panelHead}>
        <h2 id="bot-simulator-title">{t("bot.simulator.title")}</h2>
        <button
          className="button secondary small"
          onClick={() => setSession(begin())}
          type="button"
        >
          {t("bot.simulator.start")}
        </button>
      </div>
      <div className={styles.chat}>
        <div className={`bot-transcript ${styles.bubbles}`} aria-live="polite">
          {bubbles.map((bubble, index) => {
            const live = waiting && index === bubbles.length - 1;
            return (
              <div className={bubble.side} key={index}>
                {bubble.side === "system" ? null : (
                  <span className="sr-only">
                    {t(
                      bubble.side === "bot"
                        ? "bot.simulator.bot"
                        : "bot.simulator.customer",
                    )}
                  </span>
                )}
                <p dir="auto">{bubble.text}</p>
                {bubble.options ? (
                  <ol>
                    {bubble.options.map((option, position) => (
                      <li key={option.id}>
                        <button
                          dir="auto"
                          disabled={!live}
                          onClick={() =>
                            answer(option.label, {
                              type: "choice",
                              choiceId: option.id,
                            })
                          }
                          type="button"
                        >
                          <span aria-hidden="true">
                            {formatNumber(position + 1, locale)}
                          </span>
                          {option.label}
                        </button>
                      </li>
                    ))}
                  </ol>
                ) : null}
              </div>
            );
          })}
        </div>
        {waiting && current?.type === "request_location" ? (
          <button
            className="button secondary small"
            onClick={() =>
              answer(t("bot.simulator.exampleLocation"), {
                type: "location",
                latitude: 24.7136,
                longitude: 46.6753,
              })
            }
            type="button"
          >
            {t("bot.simulator.shareRiyadh")}
          </button>
        ) : null}
        {waiting && current?.type === "whatsapp_flow" ? (
          <button
            className="button secondary small"
            onClick={() =>
              answer(t("bot.simulator.formCompleted"), {
                type: "flow_response",
                flowToken: `simulator-${current.id}`,
                data: { result: "completed" },
              })
            }
            type="button"
          >
            {t("bot.simulator.completeForm")}
          </button>
        ) : null}
        {advance?.state === "ACTION" && action?.type === "action" ? (
          <div className="bot-action-boundary">
            <p>
              {t("bot.simulator.actionBoundary", {
                action: isolate(action.actionId),
              })}
            </p>
            <button
              className="button small secondary"
              onClick={() => go(action.onSuccess)}
              type="button"
            >
              {t("bot.simulator.success")}
            </button>
            <button
              className="button small secondary"
              onClick={() => go(action.onFailure)}
              type="button"
            >
              {t("bot.simulator.failure")}
            </button>
          </div>
        ) : null}
        {advance?.state === "HANDOFF" && definition.keepOpenPolicy?.mainMenu ? (
          <button
            className="button secondary small"
            onClick={() => go(definition.mainMenuNodeId ?? definition.start)}
            type="button"
          >
            {(current?.type === "handoff"
              ? current.mainMenuReturn?.label
              : undefined) ?? t("bot.mainMenu.defaultLabel")}
          </button>
        ) : null}
        {error ? (
          <p className="bot-inline-error" role="alert">
            {error}
          </p>
        ) : null}
        <div className={styles.reply}>
          <label className="sr-only" htmlFor="bot-simulator-entry">
            {t("bots.try.write")}
          </label>
          <input
            dir="auto"
            disabled={!waiting}
            id="bot-simulator-entry"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              // Inside the editor, Enter would otherwise save the draft.
              event.preventDefault();
              if (event.nativeEvent.isComposing || !draft.trim()) return;
              answer(draft, { type: "text", text: draft });
              setDraft("");
            }}
            placeholder={t("bots.try.write")}
            value={draft}
          />
          <button
            aria-label={t("bots.try.send")}
            className="button primary"
            disabled={!waiting || !draft.trim()}
            onClick={() => {
              answer(draft, { type: "text", text: draft });
              setDraft("");
            }}
            type="button"
          >
            <MarketingIcon name="send" />
          </button>
        </div>
      </div>
      <details
        className={styles.advanced}
        open={valuesError ? true : undefined}
      >
        <summary>{t("bot.simulator.values")}</summary>
        <div className={styles.fields}>
          <label htmlFor="bot-simulator-variables">
            <span className="sr-only">{t("bot.simulator.values")}</span>
            <textarea
              id="bot-simulator-variables"
              dir="ltr"
              value={valuesText}
              onChange={(event) => {
                setValuesText(event.target.value);
                setSession((now) => ({ ...now, valuesError: null }));
              }}
              aria-invalid={Boolean(valuesError)}
              aria-errormessage={
                valuesError ? "bot-simulator-variables-error" : undefined
              }
              spellCheck={false}
            />
          </label>
          {valuesError ? (
            <p
              id="bot-simulator-variables-error"
              className="bot-inline-error"
              role="alert"
            >
              {valuesError}
            </p>
          ) : null}
        </div>
      </details>
    </section>
  );
}
