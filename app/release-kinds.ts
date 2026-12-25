import type { ReleaseNoteKind } from "../packages/core/src/product-release.ts";
import type { Hue } from "./design-system/kit";

/** The colored mark of each kind of note; the word always stands beside it. */
export const RELEASE_KIND_HUES: Record<ReleaseNoteKind, Hue> = {
  ACTION: "amber",
  NEW: "violet",
  IMPROVED: "teal",
  FIXED: "sky",
  SECURITY: "coral",
};
