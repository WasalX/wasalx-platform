import type { CustomProviderDefinition } from "../../../core/src/custom-http.js";

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type MappingDirection = "inbound" | "outbound";
export class MappingError extends Error {
  constructor(
    public readonly code:
      | "INVALID_POINTER"
      | "MISSING_REQUIRED"
      | "DEPTH_LIMIT"
      | "COUNT_LIMIT"
      | "INVALID_VALUE",
    public readonly direction: MappingDirection,
    public readonly pointer: string,
  ) {
    super(`mapping ${code.toLowerCase()} at ${direction} pointer`);
    this.name = "MappingError";
  }
}

function decodePointer(pointer: string): string[] {
  if (
    !pointer.startsWith("/") ||
    [...pointer].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || code === 0x7f;
    })
  )
    throw new Error("invalid pointer");
  return pointer
    .slice(1)
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
}
function getAt(input: unknown, pointer: string): unknown {
  if (pointer === "") return input;
  let value: unknown = input;
  for (const segment of decodePointer(pointer)) {
    if (Array.isArray(value) && /^\d+$/.test(segment))
      value = value[Number(segment)];
    else if (
      value !== null &&
      typeof value === "object" &&
      Object.prototype.hasOwnProperty.call(value, segment)
    )
      value = (value as Record<string, unknown>)[segment];
    else return undefined;
  }
  return value;
}
function setAt(
  target: Record<string, unknown>,
  pointer: string,
  value: unknown,
): void {
  const segments = decodePointer(pointer);
  if (!segments.length) throw new Error("root assignment is not supported");
  let current: Record<string, unknown> = target;
  for (const segment of segments.slice(0, -1)) {
    const existing = current[segment];
    if (existing === undefined) current[segment] = {};
    else if (
      existing === null ||
      typeof existing !== "object" ||
      Array.isArray(existing)
    )
      throw new Error("mapping path collision");
    current = current[segment] as Record<string, unknown>;
  }
  current[segments.at(-1)!] = value;
}
function cloneValue(value: unknown, depth = 0): unknown {
  if (depth > 16) throw new Error("value depth limit");
  if (Array.isArray(value))
    return value.map((item) => cloneValue(item, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        cloneValue(item, depth + 1),
      ]),
    );
  return value;
}

export function mapInbound(
  definition: CustomProviderDefinition,
  payload: unknown,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (definition.mappings.inbound.length > definition.limits.maxMappingCount)
    throw new MappingError("COUNT_LIMIT", "inbound", "");
  for (const rule of definition.mappings.inbound) {
    let value: unknown;
    try {
      value = getAt(payload, rule.source);
    } catch {
      throw new MappingError("INVALID_POINTER", "inbound", rule.source);
    }
    if (value === undefined) {
      if (rule.default !== undefined) value = rule.default;
      else if (rule.required)
        throw new MappingError("MISSING_REQUIRED", "inbound", rule.source);
      else continue;
    }
    try {
      setAt(output, rule.target, cloneValue(value));
    } catch {
      throw new MappingError("INVALID_VALUE", "inbound", rule.target);
    }
  }
  return output;
}

export function mapOutbound(
  definition: CustomProviderDefinition,
  canonical: unknown,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  if (definition.mappings.outbound.length > definition.limits.maxMappingCount)
    throw new MappingError("COUNT_LIMIT", "outbound", "");
  for (const rule of definition.mappings.outbound) {
    let value: unknown;
    try {
      value = getAt(canonical, rule.source);
    } catch {
      throw new MappingError("INVALID_POINTER", "outbound", rule.source);
    }
    if (value === undefined) {
      if (rule.default !== undefined) value = rule.default;
      else if (rule.required)
        throw new MappingError("MISSING_REQUIRED", "outbound", rule.source);
      else continue;
    }
    try {
      setAt(output, rule.target, cloneValue(value));
    } catch {
      throw new MappingError("INVALID_VALUE", "outbound", rule.target);
    }
  }
  return output;
}

function renderString(template: string, context: unknown): string {
  return template.replace(/{{\s*(\/[^{}\s]*)\s*}}/g, (_match, path: string) => {
    const value = getAt(context, path);
    if (value === undefined || value === null) return "";
    if (typeof value === "object") return JSON.stringify(value);
    return String(value);
  });
}
export function renderTemplate(
  template: unknown,
  context: unknown,
  depth = 0,
): unknown {
  if (depth > 16) throw new MappingError("DEPTH_LIMIT", "outbound", "");
  if (typeof template === "string") return renderString(template, context);
  if (Array.isArray(template))
    return template.map((value) => renderTemplate(value, context, depth + 1));
  if (template && typeof template === "object")
    return Object.fromEntries(
      Object.entries(template).map(([key, value]) => [
        key,
        renderTemplate(value, context, depth + 1),
      ]),
    );
  return template;
}

export function prepareOutbound(
  definition: CustomProviderDefinition,
  canonical: unknown,
  idempotencyKey: string,
): {
  url: string;
  headers: Record<string, string>;
  body?: unknown;
  idempotencyKey: string;
} {
  const mapped = mapOutbound(definition, canonical);
  const url = renderTemplate(definition.outbound.url, canonical);
  const headers = renderTemplate(
    definition.outbound.headers,
    canonical,
  ) as Record<string, string>;
  const body =
    definition.outbound.body === undefined
      ? mapped
      : renderTemplate(definition.outbound.body, {
          ...(canonical && typeof canonical === "object"
            ? (canonical as object)
            : {}),
          payload: mapped,
        });
  return {
    url: String(url),
    headers,
    ...(body === undefined ? {} : { body }),
    idempotencyKey,
  };
}

export function getJsonPointer(value: unknown, pointer: string): unknown {
  return getAt(value, pointer);
}
