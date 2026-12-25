"use client";

import { type SetStateAction } from "react";
import { workflowStepLabel } from "./flow-model";
import { useI18n } from "../../I18nProvider";
import { formatNumber } from "../../../lib/i18n/format";
import { type BotFlowDefinition } from "../../../packages/core/src/bot-flow";
export function BotFlowEntrySettings({ value, setValue, saving, entryError }: {
  value: BotFlowDefinition;
  setValue: (value: SetStateAction<BotFlowDefinition>) => void;
  saving: boolean;
  entryError: boolean;
}) {
  const { locale, t } = useI18n();
  const entries = value.entryCommands ?? [];
  const resend = value.welcomeResendMinutes;
  const choiceStart = value.nodes.find(node => node.id === value.start)?.type === "choice";
  const invalidMinutes = resend != null && (!Number.isInteger(resend) || resend < 1 || resend > 1440);
  const updateEntry = (id: string, update: Partial<NonNullable<BotFlowDefinition["entryCommands"]>[number]>) => setValue(current => ({
    ...current, entryCommands: current.entryCommands?.map(entry => entry.id === id ? { ...entry, ...update } : entry),
  }));
  return <>
    <fieldset className="bot-flow-settings" disabled={saving}>
      <legend>{t("bot.welcome.title")}</legend>
      <div className="bot-form-grid">
        <label htmlFor="bot-welcome-mode">{t("bot.welcome.mode")}
          <select id="bot-welcome-mode" name="welcome_resend" value={resend == null ? "off" : "on"} aria-describedby="bot-welcome-help" onChange={event => setValue({ ...value, welcomeResendMinutes: event.target.value === "on" ? 60 : null })}>
            <option value="off">{t("bot.welcome.off")}</option>
            <option value="on" disabled={!choiceStart}>{t("bot.welcome.on")}</option>
          </select>
          <small id="bot-welcome-help">{t(choiceStart ? "bot.welcome.help" : "bot.welcome.choiceRequired")}</small>
        </label>
        {resend != null ? <label htmlFor="bot-welcome-minutes">{t("bot.welcome.minutes")}
          <input id="bot-welcome-minutes" name="welcome_resend_minutes" type="number" inputMode="numeric" min={1} max={1440} step={1} required value={resend || ""}
            aria-invalid={invalidMinutes || !choiceStart} aria-describedby="bot-welcome-minutes-help" onChange={event => setValue({ ...value, welcomeResendMinutes: Number(event.target.value) })} />
          <small id="bot-welcome-minutes-help">{t("bot.welcome.minutesError", { min: formatNumber(1, locale), max: formatNumber(1440, locale) })}</small>
        </label> : null}
        <label className="bot-form-wide" htmlFor="bot-main-menu-node">{t("bot.mainMenu.destination")}
          <select id="bot-main-menu-node" name="main_menu_node" value={value.mainMenuNodeId ?? ""} aria-describedby="bot-main-menu-node-help" onChange={event => setValue({ ...value, mainMenuNodeId: event.target.value || null })}>
            <option value="">{t("bot.mainMenu.start")}</option>
            {value.mainMenuNodeId != null && !value.nodes.some(node => node.id === value.mainMenuNodeId && node.type === "choice") ? <option value={value.mainMenuNodeId} disabled>{t("bot.mainMenu.destinationError")}</option> : null}
            {value.nodes.filter(node => node.type === "choice").map(node => <option key={node.id} value={node.id}>{workflowStepLabel(node.id, value, "start", locale, t)}</option>)}
          </select>
          <small id="bot-main-menu-node-help">{t("bot.mainMenu.destinationHelp")}</small>
        </label>
      </div>
    </fieldset>
    <fieldset className="bot-flow-settings" disabled={saving}>
      <legend>{t("bot.entry.title")}</legend>
      <small id="bot-entry-help">{t("bot.entry.help")}</small>
      {entries.map((entry, index) => <fieldset key={entry.id} className="bot-choice-editor" aria-describedby="bot-entry-help">
        <legend>{t("bot.entry.row", { number: formatNumber(index + 1, locale) })}</legend>
        <div className="bot-form-grid">
          <label className="bot-form-wide" htmlFor={`bot-entry-${entry.id}-aliases`}>{t("bot.entry.aliases")}
            <textarea id={`bot-entry-${entry.id}-aliases`} name={`${entry.id}_aliases`} dir="auto" required rows={2} value={entry.aliases.join("\n")} aria-invalid={entryError} aria-describedby={entryError ? "bot-entry-help bot-flow-error" : "bot-entry-help"} onChange={event => updateEntry(entry.id, { aliases: event.target.value.split("\n") })} />
          </label>
          <label htmlFor={`bot-entry-${entry.id}-target`}>{t("bot.entry.target")}
            <select id={`bot-entry-${entry.id}-target`} name={`${entry.id}_target`} required value={entry.target} onChange={event => updateEntry(entry.id, { target: event.target.value })}>
              {value.nodes.map(node => <option key={node.id} value={node.id}>{workflowStepLabel(node.id, value, "start", locale, t)}</option>)}
            </select>
          </label>
          <label htmlFor={`bot-entry-${entry.id}-enabled`}>{t("bot.entry.status")}
            <select id={`bot-entry-${entry.id}-enabled`} name={`${entry.id}_enabled`} value={String(entry.enabled)} onChange={event => updateEntry(entry.id, { enabled: event.target.value === "true" })}>
              <option value="false">{t("bot.entry.disabled")}</option><option value="true">{t("bot.entry.enabled")}</option>
            </select>
          </label>
        </div>
        <button type="button" className="button secondary small" aria-label={t("bot.entry.removeRow", { number: formatNumber(index + 1, locale) })} onClick={() => setValue(current => ({ ...current, entryCommands: current.entryCommands?.filter(item => item.id !== entry.id) }))}>{t("bot.entry.remove")}</button>
      </fieldset>)}
      <button type="button" className="button secondary small" onClick={() => setValue(current => {
        const existing = current.entryCommands ?? [];
        let ordinal = 1;
        while (existing.some(entry => entry.id === `entry_${ordinal}`)) ordinal++;
        return { ...current, entryCommands: [...existing, { id: `entry_${ordinal}`, aliases: [""], target: current.start, enabled: false }] };
      })}>{t("bot.entry.add")}</button>
    </fieldset>
  </>;
}
