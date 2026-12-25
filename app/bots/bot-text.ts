import { formatNumber } from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import {
  parseBotFlow,
  type BotFlowDefinition,
} from "../../packages/core/src/bot-flow";
import type { useI18n } from "../I18nProvider";
import { nodeDescription, workflowStepLabel } from "./editor/flow-model";
import { isolate } from "./shared";

type T = ReturnType<typeof useI18n>["t"];

export function workflowEventLabel(value: unknown, t: T) {
  const key = (
    {
      STARTED: "bot.events.started",
      MESSAGE: "bot.events.message",
      CHOICE: "bot.events.choice",
      LOCATION: "bot.events.location",
      FLOW_RESPONSE: "bot.events.flowResponse",
      ACTION_SUCCEEDED: "bot.events.actionSucceeded",
      ACTION_FAILED: "bot.events.actionFailed",
      ACTION_OUTCOME_UNKNOWN: "bot.events.actionOutcomeUnknown",
      ACTION_RETRY_REQUESTED: "bot.events.actionRetryRequested",
      HANDOFF_REQUESTED: "bot.events.handoffRequested",
      HANDOFF_COMPLETED: "bot.events.handoffCompleted",
      RESUMED: "bot.events.resumed",
      RESOLVED: "bot.events.resolved",
    } as Record<string, string>
  )[String(value).toUpperCase()];
  return t(key ?? "bot.events.unavailable");
}

export function flowDefinition(value: unknown) {
  try {
    return parseBotFlow(value);
  } catch {
    return null;
  }
}

export function keepOpenPolicySummary(
  definition: BotFlowDefinition | null,
  locale: Locale,
  t: T,
) {
  const policy = definition?.keepOpenPolicy;
  if (!policy) return t("bot.keepOpen.existing");
  return t(
    policy.humanReplyPauseMinutes === null
      ? "bot.keepOpen.summaryNoReturn"
      : policy.humanReplyPauseMinutes === 1
        ? "bot.keepOpen.summaryOne"
        : "bot.keepOpen.summary",
    {
      minutes:
        policy.humanReplyPauseMinutes === null
          ? ""
          : formatNumber(policy.humanReplyPauseMinutes, locale),
      menu: t(
        policy.mainMenu ? "bot.keepOpen.available" : "bot.keepOpen.unavailable",
      ),
      resolution: t(
        policy.customerResolution
          ? "bot.keepOpen.available"
          : "bot.keepOpen.unavailable",
      ),
    },
  );
}

export function comparisonSettingValue(
  field:
    | "name"
    | "start"
    | "maxSteps"
    | "keepOpenPolicy"
    | "welcomeResendMinutes"
    | "mainMenuNodeId"
    | "entryCommands",
  value: string | number,
  definition: BotFlowDefinition | null,
  locale: Locale,
  t: T,
) {
  if (field === "keepOpenPolicy")
    return keepOpenPolicySummary(definition, locale, t);
  if (field === "welcomeResendMinutes")
    return definition?.welcomeResendMinutes == null
      ? t("bot.welcome.off")
      : t("bot.welcome.summary", {
          minutes: formatNumber(definition.welcomeResendMinutes, locale),
        });
  if (field === "entryCommands")
    return definition?.entryCommands?.length
      ? definition.entryCommands
          .map((entry) =>
            t("bot.entry.summary", {
              aliases: isolate(entry.aliases.join(" / ")),
              target: isolate(
                workflowStepLabel(entry.target, definition, "start", locale, t),
              ),
              state: t(
                entry.enabled ? "bot.entry.enabled" : "bot.entry.disabled",
              ),
            }),
          )
          .join("; ")
      : t("bot.entry.none");
  if (field === "mainMenuNodeId")
    value = definition?.mainMenuNodeId ?? definition?.start ?? "";
  else if (field !== "start") return String(value);
  const node = definition?.nodes.find(
    (candidate) => candidate.id === String(value),
  );
  if (!node) return t("bot.conversations.stepUnavailable");
  const safeDescription = [
    "send_text",
    "send_media",
    "choice",
    "request_location",
    "send_location",
    "end",
  ].includes(node.type)
    ? nodeDescription(node, locale, t)
    : "";
  const label = workflowStepLabel(value, definition, "start", locale, t);
  return safeDescription ? `${label} · ${safeDescription}` : label;
}
