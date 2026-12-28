import { stripVTControlCharacters } from "node:util";

const steps = new Set([
  "Navigate to platform tenants",
  "Find tenant row",
  "Open the workspace",
  "Open transition dialog",
  "Select transition plan",
  "Read transition review",
  "Open cost management",
  "Check cost reassessment navigation",
  "Load cost tariff preview",
  "Check cost preview keyboard",
  "Audit cost preview",
  "Save and activate cost tariff",
  "Select first-page cost effects",
  "Submit first-page cost reassessment",
  "Reassess final cost effect with selector",
  "Withdraw cost selector evidence",
  "Select cost effects before refresh",
  "Wait for changed cost heads",
  "Reject stale cost reassessment",
  "Audit final cost reassessment",
  "Select statement version",
  "Verify lost transition response",
  "Check transition console",
  "Check revoked transition authority",
  "Select alternate plan while review is held",
  "Check controls after late review",
  "Check controls after pending plan removal",
]);

const statuses = new Set(["failed", "timedOut", "interrupted", "skipped"]);

const counts = new Set([
  "transitionReads",
  "transitionWrites",
  "deniedReads",
  "authorityPlanOptions",
  "lateReviewButtons",
  "remainingPlanOptions",
  "pendingExpectedConsole",
  "unexpectedConsole",
  "matchedLostResponseConsole",
]);
const metricPrefix = "wasalx-operator:";

export function operatorAssertionMessage(message = "") {
  // Keep the matcher signature without its arguments, values, locator or call log.
  const matcher =
    /^(?:Error: )?(expect\((?:locator|received)\)(?:\.not)?\.to[A-Z][A-Za-z]{0,45})\(/u.exec(
      stripVTControlCharacters(message),
    )?.[1];
  return matcher && `${matcher}() failed`;
}

/**
 * A timed-out case without Playwright's failure screenshot had a page that no longer answered (#1758).
 * That separates a frozen browser from a slow response or a missing element.
 */
export function operatorPageUnresponsive(result) {
  return (
    result?.status === "timedOut" &&
    !result.attachments?.some(({ name }) => name === "screenshot")
  );
}

/** One line naming each registered case that did not pass, safe for a public log. */
export function operatorFailureSummary(cases, registered) {
  return cases
    .filter(({ status }) => status !== "passed")
    .map((outcome) => {
      const { key, line, status, lastCompletedStep, terminalStep } = outcome;
      const name = registered.has(key) ? key : "unregistered case";
      const step = terminalStep
        ? ` in "${terminalStep}"`
        : lastCompletedStep
          ? ` after "${lastCompletedStep}"`
          : "";
      return `${name}:${Number.isSafeInteger(line) ? line : "?"} ${statuses.has(status) ? status : "unreported"}${step}${outcome.pageUnresponsive ? " (page unresponsive)" : ""}`;
    })
    .join("; ");
}

export function operatorCaseProgress(test, result) {
  let lastCompletedStep;
  let terminalStep;
  for (const step of result?.steps ?? []) {
    if (!steps.has(step.title)) continue;
    if (step.error || step.duration < 0) {
      terminalStep = step.title;
      break;
    }
    if (Number.isFinite(step.duration)) lastCompletedStep = step.title;
  }
  const observations = {};
  for (const { type, description } of [
    ...(test.annotations ?? []),
    ...(result?.annotations ?? []),
  ]) {
    if (
      typeof type !== "string" ||
      !type.startsWith(metricPrefix) ||
      typeof description !== "string" ||
      !/^[0-9]{1,4}$/u.test(description)
    )
      continue;
    const name = type.slice(metricPrefix.length);
    const value = Number(description);
    if (
      counts.has(name) ||
      (name === "authorityStatus" && value === 403) ||
      (name === "lostResponseStatus" && value === 502) ||
      (name === "checkedCostEffects" && value <= 100)
    )
      observations[name] = value;
  }
  return { lastCompletedStep, terminalStep, observations };
}
