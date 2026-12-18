const FLAG_KEY_PATTERN = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const MAX_FLAG_KEY_LENGTH = 128;
const MAX_DESCRIPTION_LENGTH = 512;
const MAX_OWNER_LENGTH = 128;
const MAX_CONFIG_BYTES = 16_384;
const MAX_FLAG_COUNT = 256;
const ALLOWED_DEFINITION_KEYS = new Set([
  "key",
  "description",
  "defaultEnabled",
  "owner",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type FeatureFlagErrorCode =
  | "INVALID_REGISTRY"
  | "DUPLICATE_FLAG_KEY"
  | "INVALID_FLAG_KEY"
  | "UNKNOWN_FLAG_KEY"
  | "INVALID_CONFIG_FORMAT"
  | "INVALID_FLAG_VALUE"
  | "CONFIG_TOO_LARGE";

export class FeatureFlagError extends Error {
  readonly code: FeatureFlagErrorCode;
  readonly flagKey?: string;

  constructor(code: FeatureFlagErrorCode, message: string, flagKey?: string) {
    super(message);
    this.name = "FeatureFlagError";
    this.code = code;
    if (flagKey !== undefined) {
      this.flagKey = flagKey;
    }
  }
}

export interface FeatureFlagDefinition {
  readonly key: string;
  readonly description: string;
  readonly defaultEnabled?: boolean;
  readonly owner?: string;
}

export interface NormalizedFeatureFlagDefinition {
  readonly key: string;
  readonly description: string;
  readonly defaultEnabled: boolean;
  readonly owner?: string;
}

export type FeatureFlagSource =
  "kill_switch" | "override" | "default" | "unknown";

export interface FeatureFlagEvaluation {
  readonly key: string;
  readonly enabled: boolean;
  readonly source: FeatureFlagSource;
  readonly killed: boolean;
}

export interface FeatureFlagConfigInput {
  readonly flags?: string | Readonly<Record<string, unknown>>;
  readonly killSwitches?: string | ReadonlyArray<unknown> | ReadonlySet<string>;
}

export interface ParsedFeatureFlagConfig {
  readonly overrides: ReadonlyMap<string, boolean>;
  readonly killSwitches: ReadonlySet<string>;
}

export interface FeatureFlagRegistry {
  readonly definitions: ReadonlyMap<string, NormalizedFeatureFlagDefinition>;
  has(key: string): boolean;
  get(key: string): NormalizedFeatureFlagDefinition | undefined;
  keys(): readonly string[];
}

export interface FeatureFlagStore {
  readonly registry: FeatureFlagRegistry;
  isEnabled(key: string): boolean;
  evaluate(key: string): FeatureFlagEvaluation;
  snapshot(): readonly FeatureFlagEvaluation[];
  update(input: FeatureFlagConfigInput): void;
  updateFromEnv(
    env: Readonly<Record<string, string | undefined>>,
    options?: FeatureFlagEnvOptions,
  ): void;
}

export interface FeatureFlagEnvOptions {
  readonly flagsEnvVar?: string;
  readonly killSwitchesEnvVar?: string;
}

export const DEFAULT_FEATURE_FLAGS_ENV_VAR = "WASALX_FEATURE_FLAGS";
export const DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR =
  "WASALX_FEATURE_KILL_SWITCHES";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidFeatureFlagKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= MAX_FLAG_KEY_LENGTH &&
    !FORBIDDEN_KEYS.has(value) &&
    FLAG_KEY_PATTERN.test(value)
  );
}

function assertValidFlagKey(value: unknown, context: string): string {
  if (!isValidFeatureFlagKey(value)) {
    throw new FeatureFlagError(
      "INVALID_FLAG_KEY",
      `${context}: invalid feature flag key (${String(value)})`,
    );
  }
  return value;
}

/**
 * Validates and freezes a row-driven feature flag registry.
 * Every flag defaults to fail-closed `false` unless `defaultEnabled: true` is explicitly set.
 */
export function createFeatureFlagRegistry(
  rows: readonly unknown[],
): FeatureFlagRegistry {
  if (!Array.isArray(rows)) {
    throw new FeatureFlagError(
      "INVALID_REGISTRY",
      "Feature flag registry must be an array of flag definitions",
    );
  }
  if (rows.length > MAX_FLAG_COUNT) {
    throw new FeatureFlagError(
      "INVALID_REGISTRY",
      `Feature flag registry exceeds maximum of ${MAX_FLAG_COUNT} entries`,
    );
  }

  const definitions = new Map<string, NormalizedFeatureFlagDefinition>();

  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    const rowLabel = `row[${index}]`;
    if (!isPlainRecord(row)) {
      throw new FeatureFlagError(
        "INVALID_REGISTRY",
        `${rowLabel}: feature flag definition must be an object`,
      );
    }
    for (const prop of Object.keys(row)) {
      if (!ALLOWED_DEFINITION_KEYS.has(prop)) {
        throw new FeatureFlagError(
          "INVALID_REGISTRY",
          `${rowLabel}: unknown property "${prop}" in feature flag definition`,
        );
      }
    }
    const key = assertValidFlagKey(row.key, rowLabel);
    if (definitions.has(key)) {
      throw new FeatureFlagError(
        "DUPLICATE_FLAG_KEY",
        `${rowLabel}: duplicate feature flag key "${key}"`,
        key,
      );
    }
    if (
      typeof row.description !== "string" ||
      row.description.trim().length === 0 ||
      row.description.length > MAX_DESCRIPTION_LENGTH
    ) {
      throw new FeatureFlagError(
        "INVALID_REGISTRY",
        `${rowLabel} (${key}): description must be a non-empty string up to ${MAX_DESCRIPTION_LENGTH} characters`,
        key,
      );
    }
    if (
      row.defaultEnabled !== undefined &&
      typeof row.defaultEnabled !== "boolean"
    ) {
      throw new FeatureFlagError(
        "INVALID_FLAG_VALUE",
        `${rowLabel} (${key}): defaultEnabled must be a boolean`,
        key,
      );
    }
    if (
      row.owner !== undefined &&
      (typeof row.owner !== "string" ||
        row.owner.trim().length === 0 ||
        row.owner.length > MAX_OWNER_LENGTH)
    ) {
      throw new FeatureFlagError(
        "INVALID_REGISTRY",
        `${rowLabel} (${key}): owner must be a non-empty string up to ${MAX_OWNER_LENGTH} characters`,
        key,
      );
    }

    const normalized: NormalizedFeatureFlagDefinition = Object.freeze({
      key,
      description: row.description.trim(),
      defaultEnabled: row.defaultEnabled ?? false,
      ...(row.owner !== undefined ? { owner: row.owner.trim() } : {}),
    });
    definitions.set(key, normalized);
  }

  const orderedKeys = Object.freeze([...definitions.keys()]);
  return Object.freeze({
    definitions,
    has(key: string): boolean {
      return definitions.has(key);
    },
    get(key: string): NormalizedFeatureFlagDefinition | undefined {
      return definitions.get(key);
    },
    keys(): readonly string[] {
      return orderedKeys;
    },
  });
}

function parseJsonBounded(raw: string, label: string): unknown {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONFIG_BYTES) {
    throw new FeatureFlagError(
      "CONFIG_TOO_LARGE",
      `${label} exceeds maximum size of ${MAX_CONFIG_BYTES} bytes`,
    );
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new FeatureFlagError(
      "INVALID_CONFIG_FORMAT",
      `${label} must be valid JSON`,
    );
  }
}

function assertRegisteredFlagKey(
  registry: FeatureFlagRegistry,
  key: unknown,
  label: string,
): string {
  const validKey = assertValidFlagKey(key, label);
  if (!registry.has(validKey)) {
    throw new FeatureFlagError(
      "UNKNOWN_FLAG_KEY",
      `${label}: unknown feature flag "${validKey}"`,
      validKey,
    );
  }
  return validKey;
}

export function parseFeatureFlagOverrides(
  registry: FeatureFlagRegistry,
  raw: string | Readonly<Record<string, unknown>> | undefined,
  label = DEFAULT_FEATURE_FLAGS_ENV_VAR,
): ReadonlyMap<string, boolean> {
  const overrides = new Map<string, boolean>();
  if (raw === undefined) return overrides;

  let source: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return overrides;
    source = parseJsonBounded(raw, label);
  }

  if (!isPlainRecord(source)) {
    throw new FeatureFlagError(
      "INVALID_CONFIG_FORMAT",
      `${label} must be a JSON object mapping flag keys to booleans`,
    );
  }

  for (const [key, value] of Object.entries(source)) {
    const validKey = assertRegisteredFlagKey(registry, key, label);
    if (typeof value !== "boolean") {
      throw new FeatureFlagError(
        "INVALID_FLAG_VALUE",
        `${label}: flag "${validKey}" must be a boolean`,
        validKey,
      );
    }
    overrides.set(validKey, value);
  }
  return overrides;
}

export function parseFeatureKillSwitches(
  registry: FeatureFlagRegistry,
  raw: string | ReadonlyArray<unknown> | ReadonlySet<string> | undefined,
  label = DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR,
): ReadonlySet<string> {
  const killed = new Set<string>();
  if (raw === undefined) return killed;

  let entries: unknown[];
  if (typeof raw === "string") {
    if (raw.trim().length === 0) return killed;
    const parsed = parseJsonBounded(raw, label);
    if (!Array.isArray(parsed)) {
      throw new FeatureFlagError(
        "INVALID_CONFIG_FORMAT",
        `${label} must be a JSON array of feature flag keys`,
      );
    }
    entries = parsed;
  } else if (raw instanceof Set) {
    entries = [...raw];
  } else if (Array.isArray(raw)) {
    entries = [...raw];
  } else {
    throw new FeatureFlagError(
      "INVALID_CONFIG_FORMAT",
      `${label} must be a JSON array or Set of feature flag keys`,
    );
  }

  for (const entry of entries) {
    const validKey = assertRegisteredFlagKey(registry, entry, label);
    killed.add(validKey);
  }
  return killed;
}

export function parseFeatureFlagConfig(
  registry: FeatureFlagRegistry,
  input: FeatureFlagConfigInput = {},
  options: FeatureFlagEnvOptions = {},
): ParsedFeatureFlagConfig {
  const flagsLabel = options.flagsEnvVar ?? DEFAULT_FEATURE_FLAGS_ENV_VAR;
  const killSwitchesLabel =
    options.killSwitchesEnvVar ?? DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR;
  return Object.freeze({
    overrides: parseFeatureFlagOverrides(registry, input.flags, flagsLabel),
    killSwitches: parseFeatureKillSwitches(
      registry,
      input.killSwitches,
      killSwitchesLabel,
    ),
  });
}

export function parseFeatureFlagsFromEnv(
  registry: FeatureFlagRegistry,
  env: Readonly<Record<string, string | undefined>>,
  options: FeatureFlagEnvOptions = {},
): ParsedFeatureFlagConfig {
  const flagsEnvVar = options.flagsEnvVar ?? DEFAULT_FEATURE_FLAGS_ENV_VAR;
  const killSwitchesEnvVar =
    options.killSwitchesEnvVar ?? DEFAULT_FEATURE_KILL_SWITCHES_ENV_VAR;
  return parseFeatureFlagConfig(
    registry,
    {
      flags: env[flagsEnvVar],
      killSwitches: env[killSwitchesEnvVar],
    },
    { flagsEnvVar, killSwitchesEnvVar },
  );
}

/**
 * Evaluates a single flag key against a registry and validated config.
 * Unknown keys and killed flags fail closed to `false`.
 */
export function evaluateFeatureFlag(
  registry: FeatureFlagRegistry,
  config: ParsedFeatureFlagConfig,
  key: string,
): FeatureFlagEvaluation {
  const definition = registry.get(key);
  if (definition === undefined) {
    return Object.freeze({
      key,
      enabled: false,
      source: "unknown",
      killed: false,
    });
  }
  if (config.killSwitches.has(key)) {
    return Object.freeze({
      key,
      enabled: false,
      source: "kill_switch",
      killed: true,
    });
  }
  const override = config.overrides.get(key);
  if (override !== undefined) {
    return Object.freeze({
      key,
      enabled: override,
      source: "override",
      killed: false,
    });
  }
  return Object.freeze({
    key,
    enabled: definition.defaultEnabled,
    source: "default",
    killed: false,
  });
}

/**
 * Creates a runtime feature flag store supporting atomic, schema-validated updates
 * without process rebuilds. Failed updates leave the previous valid config intact.
 */
export function createFeatureFlagStore(
  registry: FeatureFlagRegistry,
  initialInput: FeatureFlagConfigInput = {},
  options: FeatureFlagEnvOptions = {},
): FeatureFlagStore {
  let current = parseFeatureFlagConfig(registry, initialInput, options);

  return {
    registry,
    isEnabled(key: string): boolean {
      return evaluateFeatureFlag(registry, current, key).enabled;
    },
    evaluate(key: string): FeatureFlagEvaluation {
      return evaluateFeatureFlag(registry, current, key);
    },
    snapshot(): readonly FeatureFlagEvaluation[] {
      return Object.freeze(
        registry
          .keys()
          .map((key) => evaluateFeatureFlag(registry, current, key)),
      );
    },
    update(input: FeatureFlagConfigInput): void {
      current = parseFeatureFlagConfig(registry, input, options);
    },
    updateFromEnv(
      env: Readonly<Record<string, string | undefined>>,
      envOptions: FeatureFlagEnvOptions = options,
    ): void {
      current = parseFeatureFlagsFromEnv(registry, env, envOptions);
    },
  };
}
