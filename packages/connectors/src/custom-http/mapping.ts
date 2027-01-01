import {
  decodePointer,
  hasTargetCollision,
} from "../../../core/src/custom-http-pointer.js";
import type { CustomProviderDefinition } from "../../../core/src/custom-http.js";

export const MAX_JSON_DEPTH = 16;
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

type MappingDefinition = Pick<CustomProviderDefinition, "mappings" | "limits">;

function readPath(input: unknown, segments: string[]): unknown {
  let value = input;
  for (const segment of segments) {
    if (
      value === null ||
      typeof value !== "object" ||
      (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(segment))
    )
      return undefined;
    // JSON paths can only read own data properties, never accessors.
    const property = Object.getOwnPropertyDescriptor(value, segment);
    if (!property || !Object.hasOwn(property, "value")) return undefined;
    value = property.value;
  }
  return value;
}
export function getJsonPointer(input: unknown, pointer: string): unknown {
  if (pointer === "") return input;
  const path = decodePointer(pointer);
  if (!path) throw new Error("invalid pointer");
  return readPath(input, path);
}

function setAt(
  target: Record<string, unknown>,
  segments: string[],
  value: unknown,
): void {
  let current = target;
  for (const [index, key] of segments.entries()) {
    const leaf = index === segments.length - 1;
    if (!Object.hasOwn(current, key)) {
      // Define an own data property without invoking inherited setters.
      Object.defineProperty(current, key, {
        value: leaf ? value : {},
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else if (leaf) {
      throw new Error("mapping path collision");
    }
    if (!leaf) current = current[key] as Record<string, unknown>;
  }
}

function cloneValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_JSON_DEPTH) throw new Error("value depth limit");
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

function mapFields(
  direction: MappingDirection,
  definition: MappingDefinition,
  input: unknown,
  consume?: (value: unknown) => void,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  const rules = definition.mappings[direction];
  if (rules.length > definition.limits.maxMappingCount)
    throw new MappingError("COUNT_LIMIT", direction, "");
  if (hasTargetCollision(rules))
    throw new MappingError("INVALID_VALUE", direction, "");
  for (const rule of rules) {
    const source = decodePointer(rule.source);
    const target = decodePointer(rule.target);
    if (!source || !target)
      throw new MappingError(
        "INVALID_POINTER",
        direction,
        !source ? rule.source : rule.target,
      );
    if (
      Math.max(source.length, target.length) > definition.limits.maxMappingDepth
    )
      throw new MappingError("DEPTH_LIMIT", direction, "");
    let value = readPath(input, source);
    if (value === undefined) {
      if (rule.default !== undefined) value = rule.default;
      else if (rule.required)
        throw new MappingError("MISSING_REQUIRED", direction, rule.source);
      else continue;
    }
    consume?.(value);
    try {
      setAt(output, target, cloneValue(value));
    } catch {
      throw new MappingError("INVALID_VALUE", direction, rule.target);
    }
  }
  return output;
}

export function mapInbound(
  definition: MappingDefinition,
  payload: unknown,
  consume?: (value: unknown) => void,
): Record<string, unknown> {
  return mapFields("inbound", definition, payload, consume);
}

export function mapOutbound(
  definition: MappingDefinition,
  canonical: unknown,
): Record<string, unknown> {
  return mapFields("outbound", definition, canonical);
}

function renderString(
  template: string,
  context: unknown,
  consume?: (text: string) => void,
): string {
  return template.replace(/{{\s*(\/[^{}\s]*)\s*}}/g, (_match, path: string) => {
    const value = getJsonPointer(context, path);
    if (value === undefined || value === null) return "";
    const text =
      typeof value === "object" ? JSON.stringify(value) : String(value);
    consume?.(text);
    return text;
  });
}
export function renderTemplate(
  template: unknown,
  context: unknown,
  depth = 0,
  consume?: (text: string) => void,
): unknown {
  if (depth > MAX_JSON_DEPTH)
    throw new MappingError("DEPTH_LIMIT", "outbound", "");
  if (typeof template === "string")
    return renderString(template, context, consume);
  if (Array.isArray(template))
    return template.map((value) =>
      renderTemplate(value, context, depth + 1, consume),
    );
  if (template && typeof template === "object")
    return Object.fromEntries(
      Object.entries(template).map(([key, value]) => [
        key,
        renderTemplate(value, context, depth + 1, consume),
      ]),
    );
  return template;
}

export function renderOutboundBody(
  definition: MappingDefinition & { outbound?: { body?: unknown } },
  canonical: unknown,
  budget?: { mapped(value: unknown): void; replacement(text: string): void },
): unknown {
  const mapped = mapFields("outbound", definition, canonical, budget?.mapped);
  if (definition.outbound?.body === undefined) return mapped;
  return renderTemplate(
    definition.outbound.body,
    {
      ...(canonical && typeof canonical === "object" ? canonical : {}),
      payload: mapped,
    },
    0,
    budget?.replacement,
  );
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
  const body = renderOutboundBody(definition, canonical);
  const url = renderTemplate(definition.outbound.url, canonical);
  const headers = renderTemplate(
    definition.outbound.headers,
    canonical,
  ) as Record<string, string>;
  return {
    url: String(url),
    headers,
    ...(body === undefined ? {} : { body }),
    idempotencyKey,
  };
}
