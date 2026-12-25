"use client";

import { type SetStateAction } from "react";
import { workflowStepLabel } from "./flow-model";
import { useI18n } from "../../I18nProvider";
import { formatNumber } from "../../../lib/i18n/format";
import {
  MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES,
  defaultBotKeepOpenPolicy,
  type BotFlowDefinition,
} from "../../../packages/core/src/bot-flow";
import styles from "./editor.module.css";

export type EditingDirection = "auto" | "ltr" | "rtl";

/** Everything about the bot that is not one step. */
export function BotFlowSettings({
  value,
  setValue,
  saving,
  entryError,
  direction,
  setDirection,
}: {
  value: BotFlowDefinition;
  setValue: (value: SetStateAction<BotFlowDefinition>) => void;
  saving: boolean;
  entryError: boolean;
  direction: EditingDirection;
  setDirection: (direction: EditingDirection) => void;
}) {
  const { locale, t } = useI18n();
  return (
    <div className={styles.settings}>
      <div className={styles.fields}>
        <label htmlFor="bot-flow-start">
          {t("bot.editor.firstStep")}
          <select
            id="bot-flow-start"
            name="flow_start"
            required
            value={value.start}
            onChange={(event) =>
              setValue({ ...value, start: event.target.value })
            }
          >
            {value.nodes.map((node) => (
              <option key={node.id} value={node.id}>
                {workflowStepLabel(node.id, value, "start", locale, t)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <BotFlowEntrySettings
        value={value}
        setValue={setValue}
        saving={saving}
        entryError={entryError}
      />
      <fieldset className="bot-flow-settings" disabled={saving}>
        <legend>{t("bot.keepOpen.title")}</legend>
        <div className="bot-form-grid">
          <label className="bot-form-wide" htmlFor="bot-keep-open-mode">
            {t("bot.keepOpen.mode")}
            <select
              id="bot-keep-open-mode"
              name="keep_open_mode"
              aria-describedby="bot-keep-open-help"
              value={value.keepOpenPolicy ? "enabled" : "existing"}
              onChange={(event) => {
                const next = { ...value };
                if (event.target.value === "enabled")
                  next.keepOpenPolicy = defaultBotKeepOpenPolicy();
                else delete next.keepOpenPolicy;
                setValue(next);
              }}
            >
              <option value="existing">{t("bot.keepOpen.existing")}</option>
              <option value="enabled">{t("bot.keepOpen.enabled")}</option>
            </select>
            <small id="bot-keep-open-help">
              {t(
                value.keepOpenPolicy
                  ? "bot.keepOpen.help"
                  : "bot.keepOpen.existingHelp",
              )}
            </small>
          </label>
          {value.keepOpenPolicy ? (
            <>
              <label htmlFor="bot-keep-open-return">
                {t("bot.keepOpen.return")}
                <select
                  id="bot-keep-open-return"
                  name="bot_return"
                  aria-describedby="bot-keep-open-return-help"
                  value={
                    value.keepOpenPolicy.humanReplyPauseMinutes === null
                      ? "off"
                      : "on"
                  }
                  onChange={(event) =>
                    setValue({
                      ...value,
                      keepOpenPolicy: {
                        ...value.keepOpenPolicy!,
                        humanReplyPauseMinutes:
                          event.target.value === "off"
                            ? null
                            : defaultBotKeepOpenPolicy().humanReplyPauseMinutes,
                      },
                    })
                  }
                >
                  <option value="on">{t("bot.keepOpen.returnOn")}</option>
                  <option value="off">{t("bot.keepOpen.returnOff")}</option>
                </select>
                <small id="bot-keep-open-return-help">
                  {t(
                    value.keepOpenPolicy.humanReplyPauseMinutes === null
                      ? "bot.keepOpen.returnOffHelp"
                      : "bot.keepOpen.returnHelp",
                  )}
                </small>
              </label>
              {value.keepOpenPolicy.humanReplyPauseMinutes !== null ? (
                <label htmlFor="bot-keep-open-minutes">
                  {t("bot.keepOpen.minutes")}
                  <input
                    id="bot-keep-open-minutes"
                    name="human_reply_pause_minutes"
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES}
                    step={1}
                    required
                    aria-describedby="bot-keep-open-minutes-help"
                    value={value.keepOpenPolicy.humanReplyPauseMinutes || ""}
                    onChange={(event) =>
                      setValue({
                        ...value,
                        keepOpenPolicy: {
                          ...value.keepOpenPolicy!,
                          humanReplyPauseMinutes: Number(event.target.value),
                        },
                      })
                    }
                  />
                  <small id="bot-keep-open-minutes-help">
                    {t("bot.keepOpen.minutesHelp", {
                      min: formatNumber(1, locale),
                      max: formatNumber(
                        MAX_BOT_HUMAN_REPLY_PAUSE_MINUTES,
                        locale,
                      ),
                      default: formatNumber(
                        defaultBotKeepOpenPolicy().humanReplyPauseMinutes!,
                        locale,
                      ),
                    })}
                  </small>
                </label>
              ) : null}
              <label htmlFor="bot-keep-open-menu">
                {t("bot.keepOpen.mainMenu")}
                <select
                  id="bot-keep-open-menu"
                  name="customer_main_menu"
                  aria-describedby="bot-keep-open-menu-help"
                  value={String(value.keepOpenPolicy.mainMenu)}
                  onChange={(event) =>
                    setValue({
                      ...value,
                      keepOpenPolicy: {
                        ...value.keepOpenPolicy!,
                        mainMenu: event.target.value === "true",
                      },
                    })
                  }
                >
                  <option value="true">{t("bot.keepOpen.available")}</option>
                  <option value="false">{t("bot.keepOpen.unavailable")}</option>
                </select>
                <small id="bot-keep-open-menu-help">
                  {t("bot.keepOpen.mainMenuHelp")}
                </small>
              </label>
              <label htmlFor="bot-keep-open-resolution">
                {t("bot.keepOpen.customerResolution")}
                <select
                  id="bot-keep-open-resolution"
                  name="customer_resolution"
                  aria-describedby="bot-keep-open-resolution-help"
                  value={String(value.keepOpenPolicy.customerResolution)}
                  onChange={(event) =>
                    setValue({
                      ...value,
                      keepOpenPolicy: {
                        ...value.keepOpenPolicy!,
                        customerResolution: event.target.value === "true",
                      },
                    })
                  }
                >
                  <option value="true">{t("bot.keepOpen.available")}</option>
                  <option value="false">{t("bot.keepOpen.unavailable")}</option>
                </select>
                <small id="bot-keep-open-resolution-help">
                  {t("bot.keepOpen.customerResolutionHelp")}
                </small>
              </label>
            </>
          ) : null}
        </div>
      </fieldset>

      <details className={styles.advanced}>
        <summary>{t("bots.step.advanced")}</summary>
        <div className={styles.fields}>
          <label htmlFor="bot-flow-max-steps">
            {t("bot.editor.maxSteps")}
            <input
              id="bot-flow-max-steps"
              name="max_steps"
              required
              type="number"
              min={1}
              max={100}
              inputMode="numeric"
              value={value.maxSteps}
              onChange={(event) =>
                setValue({ ...value, maxSteps: Number(event.target.value) })
              }
            />
            <small>{t("bot.editor.maxStepsHelp")}</small>
          </label>
          <label htmlFor="bot-flow-direction">
            {t("bot.editor.direction")}
            <select
              id="bot-flow-direction"
              name="editing_direction"
              value={direction}
              onChange={(event) =>
                setDirection(event.target.value as "auto" | "ltr" | "rtl")
              }
            >
              <option value="auto">{t("bot.editor.directionAuto")}</option>
              <option value="ltr">{t("bot.editor.directionLtr")}</option>
              <option value="rtl">{t("bot.editor.directionRtl")}</option>
            </select>
            <small>{t("bot.editor.directionHelp")}</small>
          </label>
        </div>
      </details>
    </div>
  );
}

function BotFlowEntrySettings({
  value,
  setValue,
  saving,
  entryError,
}: {
  value: BotFlowDefinition;
  setValue: (value: SetStateAction<BotFlowDefinition>) => void;
  saving: boolean;
  entryError: boolean;
}) {
  const { locale, t } = useI18n();
  const entries = value.entryCommands ?? [];
  const resend = value.welcomeResendMinutes;
  const choiceStart =
    value.nodes.find((node) => node.id === value.start)?.type === "choice";
  const invalidMinutes =
    resend != null &&
    (!Number.isInteger(resend) || resend < 1 || resend > 1440);
  const updateEntry = (
    id: string,
    update: Partial<NonNullable<BotFlowDefinition["entryCommands"]>[number]>,
  ) =>
    setValue((current) => ({
      ...current,
      entryCommands: current.entryCommands?.map((entry) =>
        entry.id === id ? { ...entry, ...update } : entry,
      ),
    }));
  return (
    <>
      <fieldset className="bot-flow-settings" disabled={saving}>
        <legend>{t("bot.welcome.title")}</legend>
        <div className="bot-form-grid">
          <label htmlFor="bot-welcome-mode">
            {t("bot.welcome.mode")}
            <select
              id="bot-welcome-mode"
              name="welcome_resend"
              value={resend == null ? "off" : "on"}
              aria-describedby="bot-welcome-help"
              onChange={(event) =>
                setValue({
                  ...value,
                  welcomeResendMinutes: event.target.value === "on" ? 60 : null,
                })
              }
            >
              <option value="off">{t("bot.welcome.off")}</option>
              <option value="on" disabled={!choiceStart}>
                {t("bot.welcome.on")}
              </option>
            </select>
            <small id="bot-welcome-help">
              {t(
                choiceStart ? "bot.welcome.help" : "bot.welcome.choiceRequired",
              )}
            </small>
          </label>
          {resend != null ? (
            <label htmlFor="bot-welcome-minutes">
              {t("bot.welcome.minutes")}
              <input
                id="bot-welcome-minutes"
                name="welcome_resend_minutes"
                type="number"
                inputMode="numeric"
                min={1}
                max={1440}
                step={1}
                required
                value={resend || ""}
                aria-invalid={invalidMinutes || !choiceStart}
                aria-describedby="bot-welcome-minutes-help"
                onChange={(event) =>
                  setValue({
                    ...value,
                    welcomeResendMinutes: Number(event.target.value),
                  })
                }
              />
              <small id="bot-welcome-minutes-help">
                {t("bot.welcome.minutesError", {
                  min: formatNumber(1, locale),
                  max: formatNumber(1440, locale),
                })}
              </small>
            </label>
          ) : null}
          <label className="bot-form-wide" htmlFor="bot-main-menu-node">
            {t("bot.mainMenu.destination")}
            <select
              id="bot-main-menu-node"
              name="main_menu_node"
              value={value.mainMenuNodeId ?? ""}
              aria-describedby="bot-main-menu-node-help"
              onChange={(event) =>
                setValue({
                  ...value,
                  mainMenuNodeId: event.target.value || null,
                })
              }
            >
              <option value="">{t("bot.mainMenu.start")}</option>
              {value.mainMenuNodeId != null &&
              !value.nodes.some(
                (node) =>
                  node.id === value.mainMenuNodeId && node.type === "choice",
              ) ? (
                <option value={value.mainMenuNodeId} disabled>
                  {t("bot.mainMenu.destinationError")}
                </option>
              ) : null}
              {value.nodes
                .filter((node) => node.type === "choice")
                .map((node) => (
                  <option key={node.id} value={node.id}>
                    {workflowStepLabel(node.id, value, "start", locale, t)}
                  </option>
                ))}
            </select>
            <small id="bot-main-menu-node-help">
              {t("bot.mainMenu.destinationHelp")}
            </small>
          </label>
        </div>
      </fieldset>
      <fieldset className="bot-flow-settings" disabled={saving}>
        <legend>{t("bot.entry.title")}</legend>
        <small id="bot-entry-help">{t("bot.entry.help")}</small>
        {entries.map((entry, index) => (
          <fieldset
            key={entry.id}
            className="bot-choice-editor"
            aria-describedby="bot-entry-help"
          >
            <legend>
              {t("bot.entry.row", { number: formatNumber(index + 1, locale) })}
            </legend>
            <div className="bot-form-grid">
              <label
                className="bot-form-wide"
                htmlFor={`bot-entry-${entry.id}-aliases`}
              >
                {t("bot.entry.aliases")}
                <textarea
                  id={`bot-entry-${entry.id}-aliases`}
                  name={`${entry.id}_aliases`}
                  dir="auto"
                  required
                  rows={2}
                  value={entry.aliases.join("\n")}
                  aria-invalid={entryError}
                  aria-describedby={
                    entryError
                      ? "bot-entry-help bot-flow-error"
                      : "bot-entry-help"
                  }
                  onChange={(event) =>
                    updateEntry(entry.id, {
                      aliases: event.target.value.split("\n"),
                    })
                  }
                />
              </label>
              <label htmlFor={`bot-entry-${entry.id}-target`}>
                {t("bot.entry.target")}
                <select
                  id={`bot-entry-${entry.id}-target`}
                  name={`${entry.id}_target`}
                  required
                  value={entry.target}
                  onChange={(event) =>
                    updateEntry(entry.id, { target: event.target.value })
                  }
                >
                  {value.nodes.map((node) => (
                    <option key={node.id} value={node.id}>
                      {workflowStepLabel(node.id, value, "start", locale, t)}
                    </option>
                  ))}
                </select>
              </label>
              <label htmlFor={`bot-entry-${entry.id}-enabled`}>
                {t("bot.entry.status")}
                <select
                  id={`bot-entry-${entry.id}-enabled`}
                  name={`${entry.id}_enabled`}
                  value={String(entry.enabled)}
                  onChange={(event) =>
                    updateEntry(entry.id, {
                      enabled: event.target.value === "true",
                    })
                  }
                >
                  <option value="false">{t("bot.entry.disabled")}</option>
                  <option value="true">{t("bot.entry.enabled")}</option>
                </select>
              </label>
            </div>
            <button
              type="button"
              className="button secondary small"
              aria-label={t("bot.entry.removeRow", {
                number: formatNumber(index + 1, locale),
              })}
              onClick={() =>
                setValue((current) => ({
                  ...current,
                  entryCommands: current.entryCommands?.filter(
                    (item) => item.id !== entry.id,
                  ),
                }))
              }
            >
              {t("bot.entry.remove")}
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          className="button secondary small"
          onClick={() =>
            setValue((current) => {
              const existing = current.entryCommands ?? [];
              let ordinal = 1;
              while (existing.some((entry) => entry.id === `entry_${ordinal}`))
                ordinal++;
              return {
                ...current,
                entryCommands: [
                  ...existing,
                  {
                    id: `entry_${ordinal}`,
                    aliases: [""],
                    target: current.start,
                    enabled: false,
                  },
                ],
              };
            })
          }
        >
          {t("bot.entry.add")}
        </button>
      </fieldset>
    </>
  );
}
