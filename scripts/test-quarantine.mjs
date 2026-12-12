import assert from "node:assert/strict";

const maxEntries = 10;
const quarantineMs = 14 * 24 * 60 * 60 * 1000;
const caseFields = ["suite", "file", "test"];
const scopeFields = [
  ...caseFields,
  "repositoryId",
  "workflowId",
  "configurationSha",
];
const evidenceFields = [...scopeFields, "sha"];
const entryFields = [...caseFields, "bug", "ownerId", "dueOn", "startedAt"];
const sha = /^[a-f0-9]{40}$/u;
const fingerprint = /^[a-f0-9]{64}$/u;

function nonempty(value) {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.trim() === value &&
    !/[\r\n]/u.test(value)
  );
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function utcInstant(value) {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(value)
  )
    return NaN;
  const date = new Date(value);
  return date.toJSON()?.replace(".000Z", "Z") === value ? date.getTime() : NaN;
}

function sameFields(left, right, fields) {
  return fields.every((field) => left?.[field] === right?.[field]);
}

export function validateQuarantine(entries) {
  assert(Array.isArray(entries), "Test quarantine must be an array");
  assert(
    entries.length <= maxEntries,
    `Test quarantine allows at most ${maxEntries} entries`,
  );
  const cases = new Set();
  const bugs = new Set();
  for (const [index, entry] of entries.entries()) {
    const row = `Test quarantine row ${index + 1}`;
    assert(
      entry &&
        typeof entry === "object" &&
        Object.keys(entry).length === entryFields.length &&
        entryFields.every((field) => Object.hasOwn(entry, field)),
      `${row}: invalid fields`,
    );
    assert(
      nonempty(entry.suite) &&
        nonempty(entry.test) &&
        typeof entry.file === "string" &&
        /^tests\/(?:[\w.-]+\/)*[\w.-]+$/u.test(entry.file) &&
        !entry.file.split("/").some((part) => part === "." || part === ".."),
      `${row}: invalid test identity`,
    );
    assert(
      positiveId(entry.bug) &&
        positiveId(entry.ownerId) &&
        typeof entry.dueOn === "string" &&
        /^\d{4}-\d{2}-\d{2}$/u.test(entry.dueOn) &&
        Number.isFinite(utcInstant(`${entry.dueOn}T00:00:00Z`)),
      `${row}: requires a Bug, owner and UTC due date`,
    );
    assert(
      Number.isFinite(utcInstant(entry.startedAt)),
      `${row}: invalid UTC start`,
    );
    assert(
      entry.dueOn >= entry.startedAt.slice(0, 10),
      `${row}: due date precedes UTC start day`,
    );
    const key = JSON.stringify(caseFields.map((field) => entry[field]));
    assert(!cases.has(key), `${row}: duplicate test identity`);
    assert(!bugs.has(entry.bug), `${row}: duplicate Bug`);
    cases.add(key);
    bugs.add(entry.bug);
  }
  return entries;
}

function firstAttempt(result) {
  return (
    positiveId(result?.runId) &&
    positiveId(result.jobId) &&
    result.attempt === 1
  );
}

// The caller must authenticate these records independently and supply a
// protected case catalog.
export function qualifiesForQuarantine(
  entries,
  { current, history, casePolicy, bug, now } = {},
) {
  validateQuarantine(entries);
  if (
    !firstAttempt(current) ||
    current.outcome !== "fail" ||
    !positiveId(current.repositoryId) ||
    !positiveId(current.workflowId) ||
    typeof current.sha !== "string" ||
    !sha.test(current.sha) ||
    typeof current.configurationSha !== "string" ||
    !sha.test(current.configurationSha)
  )
    return false;
  if (
    casePolicy?.classification !== "nonprotected" ||
    !sameFields(current, casePolicy, scopeFields) ||
    typeof current.failureFingerprint !== "string" ||
    !fingerprint.test(current.failureFingerprint) ||
    casePolicy.transientFingerprint !== current.failureFingerprint
  )
    return false;

  const entry = entries.find((candidate) =>
    sameFields(current, candidate, caseFields),
  );
  if (
    !entry ||
    bug?.number !== entry.bug ||
    bug.repositoryId !== current.repositoryId ||
    bug.kind !== "Bug" ||
    bug.priority !== "High" ||
    bug.state !== "open" ||
    bug.ownerId !== entry.ownerId ||
    bug.dueOn !== entry.dueOn ||
    bug.createdAt !== entry.startedAt ||
    !sameFields(current, bug, caseFields)
  )
    return false;

  const start = utcInstant(entry.startedAt);
  const time = utcInstant(now);
  if (
    !(start <= time && time < start + quarantineMs) ||
    !Array.isArray(history)
  )
    return false;

  const previous = history.filter((result) =>
    sameFields(current, result, evidenceFields),
  );
  const runs = new Set([current.runId]);
  const jobs = new Set([current.jobId]);
  for (const result of previous) {
    const expectedFingerprint =
      result.outcome === "fail" ? casePolicy.transientFingerprint : undefined;
    if (
      !firstAttempt(result) ||
      runs.has(result.runId) ||
      jobs.has(result.jobId) ||
      !["pass", "fail"].includes(result.outcome) ||
      result.failureFingerprint !== expectedFingerprint
    )
      return false;
    runs.add(result.runId);
    jobs.add(result.jobId);
  }
  return previous.some((result) => result.outcome === "pass");
}
