import { createFeatureFlagRegistry } from "./feature-flags.js";

/**
 * Every feature an operator can switch for everyone or for chosen workspaces.
 * The default is what a feature does until someone changes it in the console.
 */
const FEATURES = [
  {
    key: "meta.guided-signup",
    description: "Connect a WhatsApp number through Meta's guided signup",
  },
  {
    key: "meta.coexistence",
    description:
      "Keep using the WhatsApp Business app on a number connected through guided signup",
  },
  {
    key: "routing.external-connectors",
    description:
      "Read customer routing data from Notion, Zoho and HTTPS sources",
  },
  {
    key: "routing.customer",
    description: "Change customer routing",
    defaultEnabled: true,
  },
  {
    key: "automation.plugin-actions",
    description: "Change plugin actions",
    defaultEnabled: true,
  },
  {
    key: "reports",
    description: "Open reports",
    defaultEnabled: true,
  },
] as const;

export type ProductFeature = (typeof FEATURES)[number]["key"];

export const PRODUCT_FEATURES = createFeatureFlagRegistry(FEATURES);

/** Server variables that held a feature's state before it could be changed in the console. */
const DEPLOYMENT_DEFAULTS: Partial<Record<ProductFeature, string>> = {
  "meta.guided-signup": "META_SIGNUP_ENABLED",
  "meta.coexistence": "META_COEXISTENCE_ENABLED",
  "routing.external-connectors": "CLIENT_ROUTING_EXTERNAL_CONNECTORS_ENABLED",
};

export function isProductFeature(value: unknown): value is ProductFeature {
  return typeof value === "string" && PRODUCT_FEATURES.has(value);
}

/** The state a feature has while nothing is stored for it. */
export function productFeatureDefault(
  key: ProductFeature,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const variable = DEPLOYMENT_DEFAULTS[key];
  return variable === undefined
    ? PRODUCT_FEATURES.get(key)!.defaultEnabled
    : env[variable] === "true";
}

type FeatureClient = {
  query(
    sql: string,
    values: unknown[],
  ): Promise<{ rows: Array<{ enabled?: unknown }> }>;
};

/**
 * Whether the current workspace has a feature. Pass a client that is inside the
 * workspace's transaction: `app.feature_enabled` answers for that workspace only,
 * and fails without one.
 */
export async function productFeatureEnabled(
  client: FeatureClient,
  key: ProductFeature,
  fallback = productFeatureDefault(key),
): Promise<boolean> {
  const result = await client.query(
    "SELECT app.feature_enabled($1,$2) AS enabled",
    [key, fallback],
  );
  return result.rows[0]?.enabled === true;
}
