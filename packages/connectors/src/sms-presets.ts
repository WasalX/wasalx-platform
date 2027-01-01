import {
  customHttpPresets,
  type CustomHttpPresetName,
} from "./custom-http/presets.js";
import type { CustomProviderDefinition } from "../../core/src/custom-http.js";

type SmsPresetIdentity = Readonly<CustomProviderDefinition["identity"]>;

// Keep native adapters on the same provider IDs without exposing transport
// definitions or importing connector dependencies into the browser.
export const smsPresetIdentities: Readonly<
  Partial<Record<CustomHttpPresetName, SmsPresetIdentity>>
> = Object.freeze(
  Object.fromEntries(
    Object.entries(customHttpPresets)
      .filter(([, preset]) => preset.channelKind === "SMS")
      .map(([key, preset]) => [key, Object.freeze({ ...preset.identity })]),
  ),
);
