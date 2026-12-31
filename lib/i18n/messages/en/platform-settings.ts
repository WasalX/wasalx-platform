import type { MessageDictionary } from "../../translate.ts";

/** Features and Meta apps in the operators' console. */
export const englishPlatformSettingsMessages = {
  "platformSettings.features.title": "Features",
  "platformSettings.features.help":
    "Choose which workspaces have each feature. Changes apply straight away.",
  "platformSettings.loading": "Loading settings…",
  "platformSettings.loadFailed": "Settings could not be loaded.",
  "platformSettings.retry": "Try again",
  "platformSettings.change": "Change",
  "platformSettings.close": "Close",
  "platformSettings.actionFor": "{action}: {name}",
  "platformSettings.save": "Save",
  "platformSettings.saved": "Saved.",
  "platformSettings.saveFailed": "The change was not saved. Try again.",
  "platformSettings.changed":
    "Someone else changed this. The latest setting is shown.",
  "platformSettings.more": "Show more",
  "platformSettings.registry.title": "Platform settings",
  "platformSettings.registry.help":
    "Manage typed defaults with a versioned audit trail.",
  "platformSettings.registry.maintenance_mode.title": "Maintenance mode",
  "platformSettings.registry.maintenance_mode.help":
    "Show a controlled maintenance state to affected workspaces.",
  "platformSettings.registry.retention.title": "Retention",
  "platformSettings.registry.retention.help":
    "Set the platform defaults for retained workspace records.",
  "platformSettings.registry.provider_defaults.title": "Provider defaults",
  "platformSettings.registry.provider_defaults.help":
    "Choose the default inbound and outbound transport adapters.",
  "platformSettings.registry.notification_defaults.title":
    "Notification defaults",
  "platformSettings.registry.notification_defaults.help":
    "Set the default channels for new workspace members.",
  "platformSettings.registry.guardrails.title": "Guardrails",
  "platformSettings.registry.guardrails.help":
    "Bound outbound and automation activity before it reaches production paths.",
  "platformSettings.registry.field.enabled": "Enabled",
  "platformSettings.registry.field.messageEn": "English message",
  "platformSettings.registry.field.messageAr": "Arabic message",
  "platformSettings.registry.field.resolvedCaseDays": "Resolved case days",
  "platformSettings.registry.field.mediaDays": "Media days",
  "platformSettings.registry.field.groupHistoryDays": "Group history days",
  "platformSettings.registry.field.inbound": "Inbound provider",
  "platformSettings.registry.field.outbound": "Outbound provider",
  "platformSettings.registry.field.inApp": "In-app alerts",
  "platformSettings.registry.field.email": "Email alerts",
  "platformSettings.registry.field.maxOutboundPerMinute":
    "Maximum outbound messages per minute",
  "platformSettings.registry.field.maxAutomationDepth":
    "Maximum automation depth",
  "platformSettings.registry.field.requireApproval": "Require approval",
  "platformSettings.feature.meta.guided-signup.help":
    "Connect a number by signing in with Meta.",
  "platformSettings.feature.meta.coexistence.help":
    "Keep using the app on a connected number. Needs guided signup.",
  "platformSettings.feature.routing.external-connectors.help":
    "Read customer routing data from Notion, Zoho or a web address.",
  "platformSettings.feature.routing.customer.help":
    "Edit and publish customer routing. Existing routing keeps working when this is off.",
  "platformSettings.feature.automation.plugin-actions.help":
    "Add and edit plugin actions. Existing actions keep working when this is off.",
  "platformSettings.feature.reports.help": "Open the reports screen.",
  "platformSettings.state.defaultOn": "On by default",
  "platformSettings.state.defaultOff": "Off by default",
  "platformSettings.state.EVERYONE": "On for everyone",
  "platformSettings.state.SELECTED": "Chosen workspaces",
  "platformSettings.state.NOBODY": "Off for everyone",
  "platformSettings.state.notReady": "Server setup needed",
  "platformSettings.notReady.help":
    "The server is missing the Meta settings this feature needs, so it stays unavailable until they are added.",
  "platformSettings.exceptions": "{on} on and {off} off by their own setting",
  "platformSettings.mode.label": "Who has this feature",
  "platformSettings.mode.default": "Not chosen yet ({state})",
  "platformSettings.mode.EVERYONE":
    "Everyone, except workspaces turned off below",
  "platformSettings.mode.SELECTED": "Only workspaces turned on below",
  "platformSettings.mode.NOBODY":
    "Nobody, including workspaces turned on below",
  "platformSettings.workspaces.title": "Workspaces with their own setting",
  "platformSettings.workspaces.search": "Find a workspace",
  "platformSettings.workspaces.none": "No workspace has its own setting.",
  "platformSettings.workspaces.noMatch": "No workspace matches.",
  "platformSettings.workspaces.setting": "Setting for {name}",
  "platformSettings.workspaces.follow": "Same as everyone",
  "platformSettings.workspaces.on": "On",
  "platformSettings.workspaces.off": "Off",
  "platformSettings.history.title": "History",
  "platformSettings.history.none": "No changes yet.",
  "platformSettings.history.everyone": "Everyone: {from} to {to}",
  "platformSettings.history.workspace": "{name}: {from} to {to}",
  "platformSettings.history.deleted": "Deleted workspace",
  "platformSettings.history.default": "Default",
  "platformSettings.apps.title": "Meta apps",
  "platformSettings.apps.help":
    "Accept WhatsApp webhooks from more than one Meta app.",
  "platformSettings.apps.add": "Add app",
  "platformSettings.apps.name": "App {id}",
  "platformSettings.apps.main": "Main app, set on the server",
  "platformSettings.apps.fromServer": "From the server's file",
  "platformSettings.apps.fromConsole": "Saved here",
  "platformSettings.apps.none": "No Meta app is set up.",
  "platformSettings.apps.on": "On",
  "platformSettings.apps.off": "Off",
  "platformSettings.apps.id": "Meta app ID",
  "platformSettings.apps.idHelp": "5 to 32 digits.",
  "platformSettings.apps.secret": "App secret reference",
  "platformSettings.apps.verify": "Verification token reference",
  "platformSettings.apps.referenceHelp":
    "Enter where the secret store keeps it, not the secret itself.",
  "platformSettings.apps.enabled": "Accept webhooks from this app",
  "platformSettings.apps.secretMissing":
    "The secret store has no usable secret at one of these references.",
  "platformSettings.apps.inUse":
    "Another Meta app already uses one of these references.",
  "platformSettings.apps.isMain":
    "This is the main app. Change it on the server.",
  "platformSettings.apps.invalid":
    "Check the app ID and references. The two references must be different.",
} as const satisfies MessageDictionary;
