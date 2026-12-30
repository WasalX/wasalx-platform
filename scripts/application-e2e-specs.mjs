export const englishApplicationSpecs = [
  "application.spec.ts",
  "application-meta-access.spec.ts",
  "application-meta-migration.spec.ts",
  "application-connections.spec.ts",
  "application-bot-workflows.spec.ts",
  "application-routing-plugins.spec.ts",
  "application-groups-rules.spec.ts",
  "application-deliveries.spec.ts",
  "application-governance.spec.ts",
  "application-roles.spec.ts",
];

export const arabicApplicationSpecs = [
  "arabic.spec.ts",
  "arabic-meta-access.spec.ts",
  "arabic-meta-migration.spec.ts",
  "arabic-routing.spec.ts",
  "arabic-connections.spec.ts",
  "arabic-workflows.spec.ts",
  "arabic-groups-rules.spec.ts",
  "arabic-governance.spec.ts",
];

export function applicationSpecs(locale, role) {
  const languageSpecs =
    locale === "ar" ? arabicApplicationSpecs : englishApplicationSpecs;
  return [
    ...languageSpecs,
    ...(role === "tenant_owner"
      ? ["public-site.spec.ts", "public-site-surfaces.spec.ts"]
      : []),
    ...(role === "tenant_owner"
      ? []
      : ["workspace-setup.spec.ts", "message-templates.spec.ts"]),
    ...(["tenant_admin", "auditor"].includes(role) ? ["billing.spec.ts"] : []),
    ...(role === "agent" ? ["public-pages.spec.ts"] : []),
    ...(["tenant_admin", "agent"].includes(role)
      ? ["accessibility.spec.ts"]
      : []),
    "meta-billing-diagnostic.spec.ts",
    "meta-account-policy.spec.ts",
    "meta-account-transition.spec.ts",
    "meta-managed-policy.spec.ts",
    "meta-cost.spec.ts",
    "meta-cost-statements.spec.ts",
    "meta-account-transition-execution.spec.ts",
    "meta-account-transition-execution-followups.spec.ts",
  ];
}
