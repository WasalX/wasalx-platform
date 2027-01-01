import { z } from "zod";
import {
  type JsonValue,
  type MappingDirection,
  MappingError,
  MAX_JSON_DEPTH,
  mapInbound,
  renderOutboundBody,
} from "../../../core/src/custom-http-mapping.js";
import { mappingDraftSchema } from "../../../core/src/custom-http.js";

export const PREVIEW_MAX_BYTES = 65_536;
export type MappingPreviewResult =
  | { ok: true; value: JsonValue }
  | {
      ok: false;
      code:
        | "INVALID_DRAFT"
        | "INVALID_SAMPLE"
        | "MISSING_REQUIRED"
        | "LIMIT_EXCEEDED"
        | "INVALID_MAPPING";
    };

// Strip transport fields, including credentials, before entering the mapper.
const previewDraft = mappingDraftSchema.safeExtend({
  outbound: z.object({ body: z.unknown().optional() }).optional(),
});
const encoder = new TextEncoder();
class PreviewLimit extends Error {}

function byteLength(text: string): number {
  if (text.length > PREVIEW_MAX_BYTES) throw new PreviewLimit();
  const bytes = encoder.encode(text).byteLength;
  if (bytes > PREVIEW_MAX_BYTES) throw new PreviewLimit();
  return bytes;
}

function checkJson(value: unknown, depth = 0): asserts value is JsonValue {
  if (depth > MAX_JSON_DEPTH) throw new PreviewLimit();
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    Number.isFinite(value)
  )
    return;
  if (typeof value !== "object") throw new Error("invalid JSON value");
  for (const item of Object.values(value)) checkJson(item, depth + 1);
}

function parseInput(text: string): JsonValue {
  if (typeof text !== "string") throw new Error("expected JSON text");
  byteLength(text);
  const value: unknown = JSON.parse(text);
  checkJson(value);
  return value;
}

// Charge before cloning repeated selections and joining template substitutions.
// The final serialization also accounts for keys, escaping and literal text.
function byteBudget() {
  let remaining = PREVIEW_MAX_BYTES;
  return (text: string) => {
    remaining -= byteLength(text);
    if (remaining < 0) throw new PreviewLimit();
  };
}

/** Pure, browser-local preview. Only synthetic sample data belongs in the body context. */
export function previewCustomHttpMapping(
  direction: MappingDirection,
  draftJson: string,
  sampleJson: string,
): MappingPreviewResult {
  let code: "INVALID_DRAFT" | "INVALID_SAMPLE" | "INVALID_MAPPING" =
    "INVALID_DRAFT";
  try {
    if (direction !== "inbound" && direction !== "outbound")
      return { ok: false, code };
    const draft = previewDraft.parse(parseInput(draftJson));
    code = "INVALID_SAMPLE";
    const sample = parseInput(sampleJson);
    code = "INVALID_MAPPING";
    const charge = byteBudget();
    const mapped = (value: unknown) => charge(JSON.stringify(value));
    const value =
      direction === "inbound"
        ? mapInbound(draft, sample, mapped)
        : renderOutboundBody(draft, sample, {
            mapped,
            replacement: byteBudget(),
          });
    checkJson(value);
    const serialized = JSON.stringify(value);
    byteLength(serialized);
    if (serialized.includes("secret://")) return { ok: false, code };
    return { ok: true, value };
  } catch (error) {
    if (error instanceof PreviewLimit)
      return { ok: false, code: "LIMIT_EXCEEDED" };
    if (error instanceof MappingError && error.code === "MISSING_REQUIRED")
      return { ok: false, code: error.code };
    return { ok: false, code };
  }
}
