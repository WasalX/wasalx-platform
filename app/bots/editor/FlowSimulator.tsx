"use client";

import { useState } from "react";
import { type Row, type SupportTeam, EmptyState, isolate } from "../shared";
import { effects } from "./flow-model";
import { useI18n } from "../../I18nProvider";
import { formatNumber } from "../../../lib/i18n/format";
import { advanceBotFlow, resolveBotEntryCommand, type BotFlowAdvance, type BotFlowDefinition, type BotFlowInput } from "../../../packages/core/src/bot-flow";
export function FlowSimulator({
  definition,
  actions,
  supportTeams,
}: {
  definition: BotFlowDefinition;
  actions: Row[];
  supportTeams: SupportTeam[];
}) {
  const { locale, t } = useI18n();
  const [advance, setAdvance] = useState<BotFlowAdvance | null>(null);
  const [transcript, setTranscript] = useState<
    Array<{ side: "bot" | "user" | "system"; text: string }>
  >([]);
  const [variablesText, setVariablesText] = useState(
    '{"message.text":"ORD-42","action.status":"shipped"}',
  );
  const [variablesError, setVariablesError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [entryText, setEntryText] = useState("");
  const variables = () => {
    const value = JSON.parse(variablesText) as unknown;
    if (!value || Array.isArray(value) || typeof value !== "object") throw new Error();
    const parsed = Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, String(item)]),
    );
    for (const node of definition.nodes)
      if (node.type === "whatsapp_flow") parsed[`flow.${node.id}.token`] ??= `simulator-${node.id}`;
    return parsed;
  };
  const apply = (nodeId: string | undefined, input?: BotFlowInput) => {
    let inputVariables: Record<string, string>;
    try {
      inputVariables = variables();
      setVariablesError(null);
    } catch {
      setVariablesError(t("bot.simulator.valuesInvalid"));
      setError(null);
      return;
    }
    try {
      const entry = input ? resolveBotEntryCommand(definition, nodeId, input, inputVariables) : null;
      const next = advanceBotFlow(definition, entry?.target ?? nodeId ?? definition.start, entry ? undefined : input, inputVariables);
      setAdvance(next);
      setTranscript((current) => [...current, ...effects(next, t, supportTeams)]);
      setError(null);
    } catch {
      setError(t("bot.errors.simulation"));
    }
  };
  const reset = () => {
    setTranscript([]);
    setAdvance(null);
    apply(definition.start);
  };
  return (
    <div className="bot-simulator">
      <div className="bot-section-head">
        <div>
          <h3>{t("bot.simulator.title")}</h3>
          <p>{t("bot.simulator.help")}</p>
        </div>
        <button className="button secondary small" onClick={reset}>
          {t("bot.simulator.start")}
        </button>
      </div>
      {definition.entryCommands?.some(entry => entry.enabled) ? <div className="bot-form-grid">
        <label htmlFor="bot-simulator-entry">{t("bot.entry.preview")}
          <input id="bot-simulator-entry" dir="auto" value={entryText} aria-describedby="bot-simulator-entry-help" onChange={event => setEntryText(event.target.value)} />
          <small id="bot-simulator-entry-help">{t("bot.entry.previewHelp")}</small>
        </label>
        <button type="button" className="button secondary small" disabled={!entryText.trim() || advance?.state === "ACTION" || advance?.state === "HANDOFF" || advance?.state === "RESOLVED"} onClick={() => {
          setTranscript(current => [...current, { side: "user", text: entryText }]);
          apply(advance?.currentNodeId, { type: "text", text: entryText });
        }}>{t("bot.entry.try")}</button>
      </div> : null}
      {definition.welcomeResendMinutes != null ? <p>{t("bot.welcome.previewHelp")}</p> : null}
      <label htmlFor="bot-simulator-variables">
        {t("bot.simulator.values")}
        <textarea
          id="bot-simulator-variables"
          dir="ltr"
          value={variablesText}
          onChange={(event) => {
            setVariablesText(event.target.value);
            setVariablesError(null);
          }}
          aria-invalid={Boolean(variablesError)}
          aria-errormessage={variablesError ? "bot-simulator-variables-error" : undefined}
          spellCheck={false}
        />
      </label>
      {variablesError ? (
        <p id="bot-simulator-variables-error" className="bot-inline-error" role="alert">
          {variablesError}
        </p>
      ) : null}
      {error ? (
        <p className="bot-inline-error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="bot-transcript" aria-live="polite">
        {transcript.length ? (
          transcript.map((item, index) => (
            <p key={index} className={item.side}>
              <b>
                {item.side === "bot"
                  ? t("bot.simulator.bot")
                  : item.side === "user"
                    ? t("bot.simulator.customer")
                    : t("bot.simulator.boundary")}
              </b>
              <span>{item.text}</span>
            </p>
          ))
        ) : (
          <EmptyState
            title={t("bot.simulator.emptyTitle")}
            body={t("bot.simulator.emptyBody")}
          />
        )}
      </div>
      {advance?.state === "WAITING" ? (
        <SimulatorInput
          advance={advance}
          definition={definition}
          choose={(input) => {
            setTranscript((current) => [
              ...current,
              {
                side: "user",
                text:
                  input.type === "choice"
                    ? input.choiceId
                    : input.type === "location"
                      ? t("bot.simulator.exampleLocation")
                      : input.type === "flow_response"
                        ? t("bot.simulator.formCompleted")
                        : input.text,
              },
            ]);
            apply(advance.currentNodeId, input);
          }}
        />
      ) : advance?.state === "ACTION" ? (
        <div className="bot-action-boundary">
          <p>{t("bot.simulator.actionBoundary", { action: isolate(String(advance.effects.find((effect) => effect.type === "action")?.type === "action" ? advance.effects.find((effect) => effect.type === "action")?.actionId : "")) })}</p>
          <button
            className="button small secondary"
            onClick={() => {
              const action = advance.effects.find(
                (effect) => effect.type === "action",
              );
              if (action?.type === "action") apply(action.onSuccess);
            }}
          >
            {t("bot.simulator.success")}
          </button>
          <button
            className="button small secondary"
            onClick={() => {
              const action = advance.effects.find(
                (effect) => effect.type === "action",
              );
              if (action?.type === "action") apply(action.onFailure);
            }}
          >
            {t("bot.simulator.failure")}
          </button>
          <small>
            {t(actions.length === 1 ? "bot.simulator.actionsAvailableOne" : "bot.simulator.actionsAvailable", { count: formatNumber(actions.length, locale) })}
          </small>
        </div>
      ) : advance?.state === "HANDOFF" && definition.keepOpenPolicy?.mainMenu ? <div className="bot-action-boundary">
        <p>{t("bot.mainMenu.previewHelp")}</p>
        <button type="button" className="button secondary small" onClick={() => apply(definition.mainMenuNodeId ?? definition.start)}>
          {(() => { const node = definition.nodes.find(node => node.id === advance.currentNodeId); return node?.type === "handoff" ? node.mainMenuReturn?.label ?? t("bot.mainMenu.defaultLabel") : t("bot.mainMenu.defaultLabel"); })()}
        </button>
      </div> : null}
    </div>
  );
}

export function SimulatorInput({
  advance,
  definition,
  choose,
}: {
  advance: BotFlowAdvance;
  definition: BotFlowDefinition;
  choose: (input: BotFlowInput) => void;
}) {
  const { t } = useI18n();
  const node = definition.nodes.find(
    (item) => item.id === advance.currentNodeId,
  );
  if (node?.type === "choice")
    return (
      <div className="bot-simulator-input">
        <span>{t("bot.simulator.reply")}</span>
        {node.options.map((option) => (
          <button
            className="button secondary small"
            key={option.id}
            dir="auto"
            onClick={() => choose({ type: "choice", choiceId: option.id })}
          >
            {option.label}
          </button>
        ))}
      </div>
    );
  if (node?.type === "request_location")
    return (
      <div className="bot-simulator-input">
        <span>{t("bot.simulator.reply")}</span>
        <button
          className="button secondary small"
          onClick={() =>
            choose({ type: "location", latitude: 24.7136, longitude: 46.6753 })
          }
        >
          {t("bot.simulator.shareRiyadh")}
        </button>
      </div>
    );
  if (node?.type === "whatsapp_flow")
    return (
      <div className="bot-simulator-input">
        <span>{t("bot.simulator.reply")}</span>
        <button className="button secondary small" onClick={() => choose({ type: "flow_response", flowToken: `simulator-${node.id}`, data: { result: "completed" } })}>
          {t("bot.simulator.completeForm")}
        </button>
      </div>
    );
  return null;
}
