import { stripVTControlCharacters } from "node:util";

const steps = new Set([
  "Navigate to platform tenants",
  "Find tenant row",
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
