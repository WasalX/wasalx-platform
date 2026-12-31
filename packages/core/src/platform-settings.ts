export const PLATFORM_SETTING_KEYS = [
  "maintenance_mode",
  "retention",
  "provider_defaults",
  "notification_defaults",
  "guardrails",
] as const;

export type PlatformSettingKey = (typeof PLATFORM_SETTING_KEYS)[number];

export type PlatformSettingValues = {
  maintenance_mode: {
    enabled: boolean;
    messageEn: string;
    messageAr: string;
  };
  retention: {
    resolvedCaseDays: number;
    mediaDays: number;
    groupHistoryDays: number;
  };
  provider_defaults: {
    inbound: "WAHA" | "META";
    outbound: "WAHA" | "META";
  };
  notification_defaults: {
    inApp: boolean;
    email: boolean;
  };
  guardrails: {
    maxOutboundPerMinute: number;
    maxAutomationDepth: number;
    requireApproval: boolean;
  };
};

export type PlatformSetting = {
  [K in PlatformSettingKey]: {
    key: K;
    value: PlatformSettingValues[K];
    version: number;
    updatedAt: string;
  };
}[PlatformSettingKey];

export const PLATFORM_SETTING_DEFAULTS: PlatformSettingValues = {
  maintenance_mode: { enabled: false, messageEn: "", messageAr: "" },
  retention: { resolvedCaseDays: 90, mediaDays: 30, groupHistoryDays: 90 },
  provider_defaults: { inbound: "WAHA", outbound: "WAHA" },
  notification_defaults: { inApp: true, email: false },
  guardrails: {
    maxOutboundPerMinute: 60,
    maxAutomationDepth: 8,
    requireApproval: false,
  },
};

type ParsedSetting =
  { value: PlatformSettingValues[PlatformSettingKey] } | { problem: string };

export function parsePlatformSetting(
  key: unknown,
  value: unknown,
): ParsedSetting {
  if (!isPlatformSettingKey(key)) return { problem: "Unknown setting key" };
  if (!record(value)) return { problem: "A setting value must be an object" };
  const expected = Object.keys(PLATFORM_SETTING_DEFAULTS[key]).sort();
  const actual = Object.keys(value).sort();
  if (expected.join() !== actual.join())
    return { problem: "Setting fields are invalid" };

  const valid = (() => {
    switch (key) {
      case "maintenance_mode":
        return (
          typeof value.enabled === "boolean" &&
          text(value.messageEn, 160) &&
          text(value.messageAr, 160)
        );
      case "retention":
        return (
          whole(value.resolvedCaseDays, 1, 3650) &&
          whole(value.mediaDays, 1, 3650) &&
          whole(value.groupHistoryDays, 1, 3650)
        );
      case "provider_defaults":
        return (
          enumValue(value.inbound, ["WAHA", "META"]) &&
          enumValue(value.outbound, ["WAHA", "META"])
        );
      case "notification_defaults":
        return (
          typeof value.inApp === "boolean" && typeof value.email === "boolean"
        );
      case "guardrails":
        return (
          whole(value.maxOutboundPerMinute, 1, 100000) &&
          whole(value.maxAutomationDepth, 1, 64) &&
          typeof value.requireApproval === "boolean"
        );
    }
  })();
  return valid
    ? { value: value as PlatformSettingValues[typeof key] }
    : { problem: "Setting value is outside its allowed range" };
}

export function isPlatformSettingKey(
  value: unknown,
): value is PlatformSettingKey {
  return (
    typeof value === "string" &&
    PLATFORM_SETTING_KEYS.includes(value as PlatformSettingKey)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, max: number) {
  return (
    typeof value === "string" &&
    value.length <= max &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}
function whole(value: unknown, min: number, max: number) {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= max
  );
}
function enumValue<T extends string>(
  value: unknown,
  values: readonly T[],
): value is T {
  return typeof value === "string" && values.includes(value as T);
}
