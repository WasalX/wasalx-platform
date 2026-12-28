import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  browserReportPath,
  browserShard,
} from "../../scripts/release/browser-shards.mjs";
import {
  identityCapturePath,
  identityCapturePaths,
  identityCaptureProducers,
  identityCaptureSubjects,
  identityCaptureTitle,
  identityCaptures,
} from "./identity-captures.mjs";

const themes = ["light", "dark"];
const locales = ["en", "ar"];
const standardViewports = { desktop: "desktop", "mobile-390": "mobile-390" };
const standardCapture = { themes, viewports: standardViewports };
export {
  identityCapturePath,
  identityCapturePaths,
  identityCaptureProducers,
  identityCaptureSubjects,
  identityCaptureTitle,
  identityCaptures,
};
export const adminCaptureTitle =
  "Tenant administrator captures support and team access";
export const metaCostCaptureTitle =
  "Tenant administrator captures Meta cost usage and statements";
export const privacyExportCaptureTitle =
  "Tenant administrator captures the privacy export dialog";
export const emailMatcherCaptureTitle =
  "rejects a malformed routing draft and names the rejected client row";
export const mailboxJourneyTitle =
  "mailbox editing validates address and port and reconciles a stale draft before retry";
export const groupCaptureTitle = "Tenant administrator captures the group page";
export const workflowNodeCaptureTitle =
  "Tenant administrator captures one workflow step in the reading direction";
export const groupSyncCaptureTitle =
  "Tenant administrator captures the group Team sync card in line with its siblings";
export const connectionStateCaptureTitle = (theme) =>
  `Administrator captures connection states with their next step in ${theme}`;
export const ownerAccessCaptureTitle =
  "Workspace Access retains enabled, adopted and reconciled accounts";
export const publicReceiptCaptureTitle =
  "Concurrent public deletion receipt lookups agree on safe status";
export const deletionReviewCaptureTitle =
  "records a decision against the listed receipt version";
export const paymentDiagnosticCaptureTitle =
  "Meta payment diagnostics preserve access boundaries and show only observed setup";
export const workspaceCreationCaptureTitle =
  "workspace creation enforces name limits and distinguishes accepted and rejected writes";
export const workerModeCaptureTitle =
  "worker drain and reactivate send current versions and keep a rejected write open";
export const supportCreationConflictCaptureTitle =
  "a support creation conflict directs the operator to review existing access";
export const supportCancellationConflictCaptureTitle =
  "a support cancellation conflict reloads the open request";
export const transitionReviewCaptureTitle =
  "operator records three explicit local reviews and independently selected managed target terms";

const tenantDesign = {
  ...standardCapture,
  title: () => "owner captures tenant surfaces in light and dark",
};
const connections = {
  ...standardCapture,
  file: "connection-list.fixture.ts",
  title: (theme) => `Owner captures connections and Meta signup in ${theme}`,
};
const operations = (area) => ({
  ...standardCapture,
  file: "operations-screenshots.fixture.ts",
  title: (theme) => `Owner captures ${area} in ${theme}`,
});
const platformCapture = {
  ...standardCapture,
  file: "platform-operations.spec.ts",
  title: (theme) =>
    `a stale tenant suspension in ${theme} shows a conflict, reloads and retries under a new key`,
};
const adminCapture = {
  ...standardCapture,
  file: "team-actions.fixture.ts",
  title: (theme) => `${adminCaptureTitle} in ${theme}`,
};
// One 820 px frame of a table the desktop journey captures (#1493).
const tablet = (entry) => ({ ...entry, viewports: { desktop: "tablet-820" } });
// The tablet case on the last administrator shard opens its own desktop and phone pages. That shard's report must
// hold the case, passed once, or its archive is refused.
const groupCapture = {
  ...standardCapture,
  project: "tablet-820",
  shard: 3,
  file: "group-captures.fixture.ts",
  title: () => groupCaptureTitle,
};
const metaCostCapture = {
  ...standardCapture,
  file: "meta-cost-captures.fixture.ts",
  title: (theme) => `${metaCostCaptureTitle} in ${theme}`,
};
const connectionStateCapture = {
  ...standardCapture,
  file: "connection-detail-states.fixture.ts",
  title: connectionStateCaptureTitle,
};

// The tablet owner case on shard 3 opens its own desktop and phone pages, so shard 2 gains no work (#527).
const ownerPrivacyCapture = {
  ...standardCapture,
  project: "tablet-820",
  file: "slice-three-access.fixture.ts",
  title: () => ownerAccessCaptureTitle,
};
const publicReceiptCapture = {
  ...standardCapture,
  themes: ["light", "dark-preview"],
  file: "meta-deletion.fixture.ts",
  title: () => publicReceiptCaptureTitle,
};
const deletionReviewCapture = {
  ...standardCapture,
  file: "meta-deletion-operator.spec.ts",
  title: () => `Meta deletion review ${deletionReviewCaptureTitle}`,
};
const paymentDiagnosticCapture = {
  ...standardCapture,
  role: "tenant_admin",
  file: "meta-billing-diagnostic.spec.ts",
  title: () => paymentDiagnosticCaptureTitle,
};
const platformWorkspaceCapture = {
  ...standardCapture,
  file: "platform-operations.spec.ts",
  title: () => workspaceCreationCaptureTitle,
};
const platformWorkerCapture = {
  ...standardCapture,
  file: "platform-operations.spec.ts",
  title: () => workerModeCaptureTitle,
};
const platformSupportCreationCapture = {
  ...standardCapture,
  file: "platform-operations.spec.ts",
  title: () => supportCreationConflictCaptureTitle,
};
const platformSupportCancellationCapture = {
  ...standardCapture,
  file: "platform-operations.spec.ts",
  title: () => supportCancellationConflictCaptureTitle,
};
const transitionReviewCapture = {
  ...standardCapture,
  file: "meta-transition-operator.spec.ts",
  title: () => transitionReviewCaptureTitle,
};

// Mailboxes need settings:write, so the owner produces them; client routing stays with the administrator.
const mailboxCapture = {
  ...standardCapture,
  file: "slice-six.fixture.ts",
  title: () => mailboxJourneyTitle,
};
const emailMatcherCapture = {
  ...standardCapture,
  file: "slice-one-admin-access.fixture.ts",
  title: () => emailMatcherCaptureTitle,
};

const publicSiteSpec = "public-site.spec.ts";
const publicAccessTitle = () =>
  "public access pages keep safe invitation fallbacks and keyboard navigation";
const authErrorCapture = {
  ...standardCapture,
  file: publicSiteSpec,
  title: publicAccessTitle,
};

const applicationCaptures = {
  "workspace-access-ready": {
    ...standardCapture,
    title: () =>
      "workspace membership linking preserves explicit review and access boundaries",
  },
  "tenant-shell": tenantDesign,
  "tenant-shell-menu-open": {
    ...tenantDesign,
    viewports: { desktop: "mobile-390" },
  },
  "tenant-shell-collapsed-rail": {
    ...tenantDesign,
    viewports: { desktop: "tablet-820" },
  },
  "tenant-inbox": tenantDesign,
  "tenant-cases": tenantDesign,
  "tenant-cases-narrow": tablet(tenantDesign),
  "tenant-settings": tenantDesign,
  "tenant-settings-mailboxes": tenantDesign,
  "tenant-settings-privacy": tenantDesign,
  "tenant-settings-privacy-holds": tenantDesign,
  "tenant-settings-privacy-requests": tenantDesign,
  "tenant-settings-privacy-requests-narrow": {
    ...tenantDesign,
    viewports: { desktop: "tablet-820" },
  },
  "tenant-privacy-hold-expiry": tenantDesign,
  "privacy-deletion-dialog": ownerPrivacyCapture,
  "privacy-legal-hold-dialog": ownerPrivacyCapture,
  "tenant-audit-export": tenantDesign,
  "tenant-groups": tenantDesign,
  "tenant-groups-narrow": tablet(tenantDesign),
  "tenant-groups-paused": {
    ...tenantDesign,
    viewports: { "mobile-390": "mobile-390" },
  },
  "invitation-incomplete": {
    ...standardCapture,
    themes: ["light", "dark-preview"],
    file: publicSiteSpec,
    title: publicAccessTitle,
  },
  "invitation-result-expired-or-used": {
    ...standardCapture,
    themes: ["light", "dark-preview"],
    file: publicSiteSpec,
    title: publicAccessTitle,
  },
  "invitation-result-identity-mismatch": {
    ...standardCapture,
    themes: ["light", "dark-preview"],
    file: publicSiteSpec,
    title: publicAccessTitle,
  },
  "auth-error": authErrorCapture,
  "platform-auth-error": authErrorCapture,
  "workflow-automation-list": operations("workflow-automation"),
  "workflow-automation-edit": operations("workflow-automation"),
  "client-routing-list": operations("client-routing"),
  "client-routing-edit": operations("client-routing"),
  "message-delivery-list": operations("message-delivery"),
  "message-delivery-detail": operations("message-delivery"),
  "message-delivery-review": operations("message-delivery"),
  "connections-list": connections,
  "connection-detail": connections,
  "connection-authorization": connections,
  "meta-signup-start": connections,
  "meta-signup-return": connections,
  "mailbox-empty": mailboxCapture,
  "mailbox-editor": mailboxCapture,
  "mailbox-test-unknown": mailboxCapture,
  "mailbox-mail-not-ready": mailboxCapture,
  "mailbox-activation-blocked": mailboxCapture,
  "mailbox-working": mailboxCapture,
  "mailbox-outcome-unknown": mailboxCapture,
  "mailbox-signature": mailboxCapture,
  "mailbox-paged": mailboxCapture,
  "mailbox-invalid-address": mailboxCapture,
  "mailbox-invalid-port": mailboxCapture,
};
const platformCaptures = {
  "platform-console": platformCapture,
  "platform-console-narrow": tablet(platformCapture),
  "platform-stale-write": platformCapture,
  "platform-meta-routing": platformCapture,
  "platform-meta-deletion-before-review": deletionReviewCapture,
  "platform-meta-deletion-after-review": deletionReviewCapture,
  "public-deletion-receipt-valid": publicReceiptCapture,
  "public-deletion-receipt-unavailable": publicReceiptCapture,
  "public-deletion-receipt-expired": publicReceiptCapture,
  "platform-workspace-creation": platformWorkspaceCapture,
  "platform-worker-mode": platformWorkerCapture,
  "platform-worker-reactivate": platformWorkerCapture,
  "platform-support-creation-conflict": platformSupportCreationCapture,
  "platform-support-cancellation-conflict": platformSupportCancellationCapture,
  "platform-meta-transition-before-review": transitionReviewCapture,
  "platform-meta-transition-cancel": transitionReviewCapture,
};
const adminCaptures = {
  "client-routing-email-rejected": emailMatcherCapture,
  "client-routing-email-reason": emailMatcherCapture,
  "support-access": adminCapture,
  "support-access-review": adminCapture,
  "support-teams": adminCapture,
  "team-access-members": adminCapture,
  "team-access-invite": adminCapture,
  "team-access-invite-email-rejected": adminCapture,
  "tenant-group-inbox": adminCapture,
  "tenant-rules": adminCapture,
  "tenant-ticket-workflows": adminCapture,
  "tenant-quick-jump": { ...adminCapture, viewports: { desktop: "desktop" } },
  "team-access-members-narrow": tablet(adminCapture),
  "group-configuration": groupCapture,
  "group-business-hours": groupCapture,
  "group-history-access": groupCapture,
  "group-invite": groupCapture,
  "meta-cost-period": metaCostCapture,
  "meta-cost-usage": metaCostCapture,
  "meta-cost-statements": metaCostCapture,
  "connection-state-revoked": connectionStateCapture,
  "connection-state-paused": connectionStateCapture,
  "connection-state-connecting": connectionStateCapture,
  "connection-state-awaiting-auth": connectionStateCapture,
  "connection-state-failed": connectionStateCapture,
  "privacy-export-dialog": {
    ...standardCapture,
    file: "privacy-settings.fixture.ts",
    title: () => privacyExportCaptureTitle,
  },
  "meta-payment-diagnostic": paymentDiagnosticCapture,
  "workflow-canvas-node": {
    ...standardCapture,
    themes: ["dark"],
    file: "workflow-output.fixture.ts",
    title: () => workflowNodeCaptureTitle,
  },
  "group-team-sync": {
    ...standardCapture,
    themes: ["dark"],
    file: "group-details.fixture.ts",
    title: () => groupSyncCaptureTitle,
  },
};
const captures = {
  ...applicationCaptures,
  ...platformCaptures,
  ...adminCaptures,
  ...identityCaptures,
};
const captureSets = {
  "tenant-owner": applicationCaptures,
  "tenant-admin": adminCaptures,
  platform: platformCaptures,
  "keycloak-identity": identityCaptures,
};

export function journeyCapturePath(capture, viewport, theme, locale) {
  const entry = Object.hasOwn(captures, capture)
    ? captures[capture]
    : undefined;
  if (
    !entry?.themes.includes(theme) ||
    !Object.values(entry.viewports).includes(viewport) ||
    !locales.includes(locale)
  ) {
    throw new Error(
      `Unknown journey capture: ${capture} / ${viewport} / ${theme} / ${locale}`,
    );
  }
  return `output/playwright/journey-captures/${capture}-${viewport}-${theme}-${locale}.png`;
}

export function journeyCaptureProducers(locale, shard) {
  if (shard === "keycloak-identity") return identityCaptureProducers(locale);
  const applicationSpec =
    locale === "ar" ? "arabic.spec.ts" : "application.spec.ts";
  return Object.entries(captureSets[shard]).flatMap(([capture, entry]) =>
    Object.entries(entry.viewports).flatMap(([project, viewport]) =>
      entry.themes.map((theme) => ({
        path: journeyCapturePath(capture, viewport, theme, locale),
        file: entry.file ?? applicationSpec,
        project: entry.project ?? project,
        title: entry.title(theme, locale),
        role: entry.role,
        shard: entry.shard,
      })),
    ),
  );
}

const producedBy =
  (producer) =>
  (row) => {
    const { project, file, title } = row;
    const role = row.id?.split("/")[1];
    return (
      (!producer.role || !role || role === producer.role) &&
      project === producer.project &&
      file === producer.file &&
      title === producer.title
    );
  };

export function journeyCapturePaths(locale, shard, cases = []) {
  if (shard === "keycloak-identity") {
    return identityCapturePaths(locale);
  }
  if (shard === "tenant-admin") {
    const producers = journeyCaptureProducers(locale, shard);
    return cases.flatMap((row) =>
      producers
        .filter((producer) => producedBy(producer)(row))
        .map(({ path }) => path),
    );
  }
  if (shard === "tenant-owner") {
    // A job answers only for the captures whose own case ran in it.
    return journeyCaptureProducers(locale, shard)
      .filter((producer) => cases.some(producedBy(producer)))
      .map(({ path }) => path);
  }
  const platform = shard === "platform";
  const ownerViewport = platform ? undefined : shard;
  if (
    ownerViewport !== undefined &&
    !Object.hasOwn(standardViewports, ownerViewport)
  ) {
    throw new Error(`Unknown journey capture shard: ${shard}`);
  }
  const captureSet = platform ? platformCaptures : applicationCaptures;
  return Object.entries(captureSet).flatMap(([capture, entry]) =>
    Object.entries(entry.viewports).flatMap(([owner, viewport]) =>
      ownerViewport === undefined || ownerViewport === owner
        ? entry.themes.map((theme) =>
            journeyCapturePath(capture, viewport, theme, locale),
          )
        : [],
    ),
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [, , locale, part] = process.argv;
  let paths;
  const partition = /^(tenant-admin|tenant-owner)-([1-3])$/u.exec(part ?? "");
  if (locale === "all" && part === "keycloak-identity") {
    paths = locales.flatMap((language) => journeyCapturePaths(language, part));
  } else if (partition) {
    const [, kind, index] = partition;
    const shard = browserShard(index + "/3");
    const role = kind.replace("-", "_");
    const report = JSON.parse(
      readFileSync(browserReportPath(shard, locale, role), "utf8"),
    );
    if (
      report.shard !== shard ||
      report.locale !== locale ||
      report.role !== role ||
      report.status !== "passed" ||
      !Array.isArray(report.cases) ||
      !report.cases.length
    ) {
      throw new Error(
        `Invalid application browser report for ${locale} / ${shard}`,
      );
    }
    for (const producer of journeyCaptureProducers(locale, kind)) {
      if (producer.shard !== shard) continue;
      const runs = report.cases.filter(producedBy(producer));
      if (runs.length !== 1 || runs[0].status !== "passed")
        throw new Error(
          `${producer.path} needs one passed run of "${producer.title}" on ${locale} / ${kind}-${shard}`,
        );
    }
    paths = journeyCapturePaths(locale, kind, report.cases);
  } else {
    paths = journeyCapturePaths(locale, part);
  }
  if (paths.length) process.stdout.write(paths.join("\n") + "\n");
}
