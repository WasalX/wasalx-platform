import { supportReferenceFor } from "./support-reference.ts";
import { wallClock } from "../../lib/i18n/format.ts";
import { boundedTextProblem } from "../../packages/core/src/operator-field-rules.ts";
import type {
  StatusComponent,
  StatusIncident,
} from "../../packages/core/src/platform-status.ts";

const groups = {
  component: "components",
  incident: "incidents",
  maintenance: "maintenance",
  notice: "notices",
} as const;
export type Kind = keyof typeof groups;
export const kinds = Object.keys(groups) as Kind[];
export const states = {
  component: ["OPERATIONAL", "DEGRADED", "OUTAGE", "MAINTENANCE"],
  incident: ["INVESTIGATING", "IDENTIFIED", "MONITORING", "RESOLVED"],
} as const satisfies {
  component: StatusComponent["state"][];
  incident: StatusIncident["state"][];
};

const message = { titleEn: 160, titleAr: 160, bodyEn: 2000, bodyAr: 2000 };
const component = {
  nameEn: 120,
  nameAr: 120,
  descriptionEn: 400,
  descriptionAr: 400,
};
export function textLimits(kind: Kind): Record<string, number> {
  return kind === "component" ? component : message;
}

type Row = { id: string; version: number; [key: string]: unknown };
export type RecordDraft = {
  id: string;
  version?: number;
  fields: Record<string, string>;
  ack: boolean;
};
type Snapshot = Record<Kind, RecordDraft[]>;
const uuid =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
const keyPattern = /^[a-z][a-z0-9_-]{1,63}$/u;
const nullable = new Set([
  "componentKey",
  "resolvedAt",
  "tenantId",
  "endsAt",
  "autoClearAt",
]);
const otherFields = {
  component: ["key", "position", "state"],
  incident: ["state", "componentKey", "startedAt", "resolvedAt"],
  maintenance: ["startsAt", "endsAt", "timeZone"],
  notice: ["scope", "tenantId", "startsAt", "endsAt", "autoClearAt"],
};
export function zones(current?: string) {
  const supported = Intl.supportedValuesOf("timeZone");
  return [...new Set([current ?? "UTC", "UTC", ...supported])];
}
export function utcInput(instant: string) {
  return new Date(instant).toISOString().replace(/(:00)?\.000Z$|Z$/u, "");
}

// Only the operator snapshot uses snake_case. Never infer a missing audience or version.
function readRow(kind: Kind, row: Row): RecordDraft {
  const { id, version } = row;
  if (!uuid.test(id) || !Number.isSafeInteger(version) || version < 1)
    throw new Error("invalid status identity");
  const fields: Record<string, string> = {};
  for (const name of [...Object.keys(textLimits(kind)), ...otherFields[kind]]) {
    const raw = row[name.replace(/[A-Z]/gu, (c) => "_" + c.toLowerCase())];
    if (raw === null && nullable.has(name)) fields[name] = "";
    else if (name === "position" && Number.isInteger(raw))
      fields[name] = String(raw);
    else if (typeof raw === "string")
      fields[name] = name.endsWith("At") ? utcInput(raw) : raw;
    else throw new Error("invalid status field");
  }
  if (
    kind === "notice" &&
    (typeof row.acknowledgement_required !== "boolean" ||
      !(fields.scope === "TENANT"
        ? uuid.test(fields.tenantId!)
        : fields.scope === "GLOBAL" && row.tenant_id === null))
  )
    throw new Error("invalid notice audience");
  if (
    (kind === "component" || kind === "incident") &&
    !states[kind].some((s) => s === fields.state)
  )
    throw new Error("invalid status state");
  if (
    kind === "maintenance" &&
    !wallClock(fields.startsAt + "Z", fields.timeZone!)
  )
    throw new Error("invalid maintenance zone");
  return { id, version, fields, ack: row.acknowledgement_required === true };
}

export function readSnapshot(raw: unknown): Snapshot {
  const result = {} as Snapshot;
  for (const kind of kinds) {
    const rows = (raw as Record<string, unknown>)?.[groups[kind]];
    if (!Array.isArray(rows)) throw new Error("invalid status snapshot");
    result[kind] = rows.map((row) => readRow(kind, row));
  }
  const recipients = new Set(
    result.notice.map(({ fields }) => fields.tenantId!),
  );
  const reference = supportReferenceFor(
    Array.from(recipients, (id) => ({ id })),
  );
  for (const { fields } of result.notice)
    if (fields.tenantId) fields.recipient = `#${reference(fields.tenantId)}`;
  return result;
}

export function statusPath(kind: Kind, draft: RecordDraft) {
  return `status/${kind}/${draft.id}${draft.version === undefined ? "" : `?expectedVersion=${draft.version}`}`;
}

export function statusWrite(kind: Kind, draft: RecordDraft, form: FormData) {
  const read = (name: string) => String(form.get(name) ?? "").trim();
  const errors: Record<string, string> = {};
  const body: Record<string, string | boolean | number | null> = {};
  for (const [name, max] of Object.entries(textLimits(kind))) {
    const value = read(name);
    const issue = boundedTextProblem(value, max);
    if (issue) errors[name] = issue;
    body[name] = value;
  }
  function instant(name: string, required = true) {
    const value = read(name);
    const millis = Date.parse(value + "Z");
    if (
      (value || required) &&
      (!Number.isFinite(millis) ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/u.test(
          value,
        ) ||
        !new Date(millis).toISOString().startsWith(value))
    )
      errors[name] = "date";
    body[name] = Number.isFinite(millis)
      ? new Date(millis).toISOString()
      : null;
    return millis;
  }
  if (kind === "component" || kind === "incident") {
    const state = read("state");
    if (!states[kind].some((s) => s === state)) errors.state = "required";
    body.state = state;
    if (kind === "component") {
      body.key = draft.version ? draft.fields.key! : read("key");
      if (!keyPattern.test(body.key)) errors.key = "keyFormat";
      const position = read("position");
      if (!/^\d{1,3}$/u.test(position)) errors.position = "range";
      body.position = Number(position);
    } else {
      body.componentKey = read("componentKey") || null;
      const start = instant("startedAt");
      if (state !== "RESOLVED") body.resolvedAt = null;
      else if (instant("resolvedAt") < start) errors.resolvedAt = "before";
    }
  } else {
    const start = instant("startsAt");
    if (instant("endsAt", kind === "maintenance") <= start)
      errors.endsAt = "after";
    if (kind === "maintenance") {
      const zone = read("timeZone");
      if (!zones(draft.fields.timeZone).includes(zone))
        errors.timeZone = "required";
      body.timeZone = zone;
    } else {
      // Existing notices keep their original recipients, including on a stale form.
      const scope = draft.version ? draft.fields.scope! : read("scope");
      const tenant = draft.version ? draft.fields.tenantId : read("tenantId");
      if (scope !== "TENANT" && scope !== "GLOBAL") errors.scope = "required";
      if (scope === "TENANT" && !uuid.test(tenant ?? ""))
        errors.tenantId = "required";
      body.scope = scope;
      body.tenantId = scope === "TENANT" ? tenant || null : null;
      body.acknowledgementRequired = form.has("acknowledgementRequired");
      if (instant("autoClearAt", false) < start) errors.autoClearAt = "before";
    }
  }
  return { errors, body };
}
