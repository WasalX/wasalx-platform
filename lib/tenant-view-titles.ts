import type { MessageKey } from "./i18n/messages/index.ts";

/** Document title, then the words the search dialog matches besides the name. */
export const TENANT_VIEW_TITLES: Record<
  string,
  readonly [title: MessageKey, description?: MessageKey]
> = {
  inbox: ["shell.place.inbox", "inbox.description"],
  overview: ["shell.place.home", "tenant.description.overview"],
  deliveries: ["shell.view.deliveries", "tenant.description.deliveries"],
  cases: ["shell.view.cases", "tenant.description.cases"],
  reports: ["shell.view.reports"],
  connections: ["shell.place.channels", "tenant.description.connections"],
  groups: ["shell.view.groups", "tenant.description.groups"],
  library: ["shell.place.automation"],
  automation: ["shell.view.automation", "tenant.description.automation"],
  rules: ["shell.view.rules", "tenant.description.rules"],
  routing: ["shell.view.routing", "tenant.description.routing"],
  plugins: ["shell.view.plugins", "tenant.description.plugins"],
  team: ["shell.settings.people", "tenant.description.team"],
  billing: ["shell.settings.billing", "tenant.description.billing"],
  support: ["shell.settings.support", "tenant.description.support"],
  audit: ["shell.settings.audit", "tenant.description.audit"],
  releases: ["shell.settings.releases", "releases.description"],
  settings: ["shell.place.settings", "tenant.description.settings"],
};

export function tenantViewTitle(view: string | undefined) {
  return TENANT_VIEW_TITLES[view ?? ""] ?? TENANT_VIEW_TITLES.overview!;
}
