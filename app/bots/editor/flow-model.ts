"use client";

import { type Row, type SupportTeam, type BotMediaAsset, isolate } from "../shared";
import { useI18n } from "../../I18nProvider";
import { formatNumber } from "../../../lib/i18n/format";
import { botSupportTeamName } from "../../../lib/bot-conversations";
import { directMessageCapabilities, type BotFlowAdvance, type BotFlowDefinition, type BotFlowNode } from "../../../packages/core/src/bot-flow";
export const META_CAPABILITIES = directMessageCapabilities("meta");

export const NODE_TYPES = ([
  "send_text",
  "send_media",
  "choice",
  "request_location",
  "send_location",
  "send_template",
  "whatsapp_flow",
  "action",
  "handoff",
  "end",
] satisfies BotFlowNode["type"][]).filter((type) =>
  (type !== "send_template" || META_CAPABILITIES.templates) &&
  (type !== "whatsapp_flow" || META_CAPABILITIES.metaFlows),
);

export function nodeForType(
  type: BotFlowNode["type"],
  id: string,
  next: string,
  actions: Row[],
  mediaAssets:BotMediaAsset[],
  t: ReturnType<typeof useI18n>["t"],
): BotFlowNode {
  if (type === "send_text") return { id, type, text: t("bot.node.newMessage"), next };
  if(type==="send_media")return{id,type,assetId:"",next};
  if (type === "choice")
    return {
      id,
      type,
      prompt: t("bot.node.chooseOption"),
      buttonLabel: t("bot.node.chooseButton"),
      options: [{ id: "option_1", label: t("bot.node.newOption"), next }],
    };
  if (type === "request_location")
    return { id, type, prompt: t("bot.node.shareLocation"), next };
  if (type === "send_location")
    return { id, type, latitude: 24.7136, longitude: 46.6753, next };
  if (type === "send_template")
    return { id, type, templateName: "approved_template", languageCode: "en", bodyParameters: [], transcriptText: t("bot.node.templateTranscriptDefault"), next };
  if (type === "whatsapp_flow")
    return { id, type, flowId: "1", prompt: t("bot.node.flowPromptDefault"), buttonLabel: t("bot.node.flowButtonDefault"), data: {}, next };
  if (type === "action")
    return {
      id,
      type,
      actionId: String(
        actions.find((action) => action.state === "ACTIVE")?.action_key ??
          "action.configure",
      ),
      input: {},
      onSuccess: next,
      onFailure: next,
    };
  if (type === "handoff")
    return {
      id,
      type,
      target: "CLIENT_PRIMARY",
      priority: "2 normal",
      message: t("bot.starter.handoff.message"),
    };
  return { id, type: "end" };
}

export function nextNodeId(nodes: BotFlowNode[]) {
  const used = new Set(nodes.map((node) => node.id));
  for (let index = 1; ; index++) {
    const id = `step_${index}`;
    if (!used.has(id)) return id;
  }
}

export function nextChoiceId(node: Extract<BotFlowNode, { type: "choice" }>) {
  const used = new Set(node.options.map((option) => option.id));
  for (let index = 1; ; index++) {
    const id = `option_${index}`;
    if (!used.has(id)) return id;
  }
}

export function nextActionInputKey(input: Record<string, string>) {
  for (let index = 1; ; index++) {
    const key = index === 1 ? "value" : `value_${index}`;
    if (!(key in input)) return key;
  }
}

export function renameActionInput(
  input: Record<string, string>,
  oldKey: string,
  newKey: string,
) {
  if (newKey !== oldKey && newKey in input) return input;
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => [
      key === oldKey ? newKey : key,
      value,
    ]),
  );
}

export function nodeTitle(type: string, t: ReturnType<typeof useI18n>["t"]) {
  return (
    (
      {
        send_text: t("bot.node.title.sendText"),
        send_media:t("bot.node.title.sendMedia"),
        choice: t("bot.node.title.choice"),
        request_location: t("bot.node.title.requestLocation"),
        send_location: t("bot.node.title.sendLocation"),
        send_template: t("bot.node.title.sendTemplate"),
        whatsapp_flow: t("bot.node.title.whatsappFlow"),
        action: t("bot.node.title.action"),
        handoff: t("bot.node.title.handoff"),
        end: t("bot.node.title.end"),
      } as Record<string, string>
    )[type] ?? type
  );
}

export function nodeDescription(node: BotFlowDefinition["nodes"][number], locale: "en" | "ar", t: ReturnType<typeof useI18n>["t"], supportTeams: SupportTeam[] = [], nodes: readonly BotFlowNode[] = []) {
  if (node.type === "send_text") return isolate(node.text);
  if(node.type==="send_media")return node.caption?isolate(node.caption):t("bot.media.configured");
  if (node.type === "choice")
    return t(node.options.length === 1 ? "bot.node.description.choicesOne" : "bot.node.description.choices", { prompt: isolate(node.prompt), count: formatNumber(node.options.length, locale) });
  if (node.type === "request_location") return isolate(node.prompt);
  if (node.type === "send_location")
    return `${node.name ? isolate(node.name) : t("bot.node.description.pinnedLocation")} · ${formatNumber(node.latitude, locale)}, ${formatNumber(node.longitude, locale)}`;
  if (node.type === "send_template")
    return t("bot.node.description.template", { name: isolate(node.templateName), language: isolate(node.languageCode) });
  if (node.type === "whatsapp_flow")
    return t("bot.node.description.flow", { id: isolate(node.flowId), button: isolate(node.buttonLabel) });
  if (node.type === "action")
    return t("bot.node.description.action", { action: isolate(node.actionId), success: isolate(workflowStepLabel(node.onSuccess, { nodes }, "end", locale, t)), failure: isolate(workflowStepLabel(node.onFailure, { nodes }, "end", locale, t)) });
  if (node.type === "handoff")
    return `${node.target === "FIXED" ? t("bot.node.description.fixedTeam", { team: isolate(botSupportTeamName(node.zammadGroupId, supportTeams, t("bot.assignments.teamUnavailable"))) }) : node.target === "CLIENT_ESCALATION" ? t("bot.node.clientEscalation") : t("bot.node.clientPrimary")} · ${t(node.priority==="1 low"?"bot.node.low":node.priority==="3 high"?"bot.node.high":"bot.node.normal")}${node.mainMenuReturn ? ` · ${isolate(node.mainMenuReturn.label)}` : ""}`;
  return t("bot.node.description.resolve");
}

export function workflowStepLabel(
  value: unknown,
  definition: { nodes: readonly BotFlowNode[] } | null,
  boundary: "start" | "end",
  locale: "en" | "ar",
  t: ReturnType<typeof useI18n>["t"],
) {
  if (value === null || value === undefined || value === "") return t(`bot.conversations.${boundary}`);
  const index = definition?.nodes.findIndex((candidate) => candidate.id === String(value)) ?? -1;
  const node = definition?.nodes[index];
  return node ? t("ticketEvent.stepLabel", { number: formatNumber(index + 1, locale), type: nodeTitle(node.type, t) }) : t("bot.conversations.stepUnavailable");
}

export function effects(result: BotFlowAdvance, t: ReturnType<typeof useI18n>["t"], supportTeams: SupportTeam[]) {
  return result.effects.map((effect) => {
    if (effect.type === "send_text")
      return { side: "bot" as const, text: effect.text };
    if(effect.type==="send_media")return{side:"bot" as const,text:effect.caption||t("bot.media.simulated")};
    if (effect.type === "send_choices")
      return {
        side: "bot" as const,
        text: `${effect.prompt} · ${effect.options.map((option) => option.label).join(" / ")}`,
      };
    if (effect.type === "request_location")
      return { side: "bot" as const, text: effect.prompt };
    if (effect.type === "send_location")
      return {
        side: "bot" as const,
        text: t("bot.effect.location", { location: effect.name ?? `${effect.latitude}, ${effect.longitude}` }),
      };
    if (effect.type === "send_template")
      return { side: "bot" as const, text: t("bot.effect.template", { name: isolate(effect.templateName), text: effect.transcriptText }) };
    if (effect.type === "send_whatsapp_flow")
      return { side: "bot" as const, text: t("bot.effect.flow", { prompt: effect.prompt, button: effect.buttonLabel }) };
    if (effect.type === "action")
      return {
        side: "system" as const,
        text: t("bot.effect.action", { action: isolate(effect.actionId) }),
      };
    if (effect.type === "handoff")
      return {
        side: "system" as const,
        text: t("bot.effect.handoff", { message: effect.message ? `${effect.message} · ` : "", target: effect.target === "FIXED" ? t("bot.effect.team", { team: isolate(botSupportTeamName(effect.zammadGroupId, supportTeams, t("bot.assignments.teamUnavailable"))) }) : effect.target === "CLIENT_ESCALATION" ? t("bot.effect.escalation") : t("bot.effect.primary") }),
      };
    return { side: "system" as const, text: t("bot.effect.resolved") };
  });
}
