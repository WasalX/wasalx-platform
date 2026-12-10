import { appendFileSync, lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { browserReportPath, browserShard } from "../../scripts/release/browser-shards.mjs";

const themes = ["light", "dark"];
const locales = ["en", "ar"];
const standardViewports = { desktop: "desktop", "mobile-390": "mobile-390" };
const standardCapture = { themes, viewports: standardViewports };
export const adminCaptureTitle =
  "Tenant administrator captures support and team access";
export const metaCostCaptureTitle =
  "Tenant administrator captures Meta cost usage and statements";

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
  title: (theme) => `a stale tenant suspension in ${theme} shows a conflict, reloads and retries under a new key`,
};
const adminCapture = {
  ...standardCapture,
  file: "team-actions.fixture.ts",
  title: (theme) => `${adminCaptureTitle} in ${theme}`,
};
const metaCostCapture = {
  ...standardCapture,
  file: "meta-cost-captures.fixture.ts",
  title: (theme) => `${metaCostCaptureTitle} in ${theme}`,
};

const stateCapture = (title, file) => ({
  viewports: standardViewports,
  themes: ["default"],
  title: () => title,
  file,
  matchCase: true,
});
const executionFile = "meta-account-transition-execution.spec.ts";
const recoverExecution = "Account change uses four deliberate actions and recovers the exact saved operation without replay";

const publicSiteSpec = "public-site.spec.ts";
const publicAccessTitle = () => "public access pages keep safe invitation fallbacks and keyboard navigation";
const authErrorCapture = { ...standardCapture, file: publicSiteSpec, title: publicAccessTitle };
const clientRoutingCapture = { ...operations("client-routing"), matchCase: true };

const applicationCaptures = {
  "workspace-adoption": {
    ...stateCapture("workspace membership linking preserves explicit review and access boundaries"),
    viewports: { ...standardViewports, "tablet-820": "tablet-820" },
    producers: {
      "tablet-820": {
        file: "slice-three-access.fixture.ts",
        title: "Workspace Access retains enabled, adopted and reconciled accounts",
      },
    },
  },
  "execution-ready": stateCapture(recoverExecution, executionFile),
  "execution-paused": stateCapture(recoverExecution, executionFile),
  "execution-reserved-cancel": stateCapture(
    "Reserved account change cancellation follows current execution authority without provider work",
    executionFile,
  ),
  "coexistence-stopped": stateCapture("Meta Business app consent and inert imports preserve unknown and stopped states"),
  "workspace-access-ready": {
    ...standardCapture,
    title: () => "workspace membership linking preserves explicit review and access boundaries",
  },
  "tenant-shell": tenantDesign,
  "tenant-shell-menu-open": { ...tenantDesign, viewports: { desktop: "mobile-390" } },
  "tenant-shell-collapsed-rail": { ...tenantDesign, viewports: { desktop: "tablet-820" } },
  "tenant-inbox": tenantDesign,
  "tenant-cases": tenantDesign,
  "tenant-settings": tenantDesign,
  "tenant-settings-privacy": tenantDesign,
  "tenant-settings-privacy-holds": tenantDesign,
  "tenant-settings-privacy-requests": tenantDesign,
  "tenant-settings-privacy-requests-narrow": { ...tenantDesign, viewports: { desktop: "tablet-820" } },
  "tenant-privacy-hold-expiry": tenantDesign,
  "tenant-audit-export": tenantDesign,
  "tenant-groups": tenantDesign,
  "tenant-groups-paused": { ...tenantDesign, viewports: { "mobile-390": "mobile-390" } },
  "invitation-incomplete": {
    ...standardCapture,
    themes: ["light", "dark-preview"],
    file: publicSiteSpec,
    title: publicAccessTitle,
  },
  "auth-error": authErrorCapture,
  "platform-auth-error": authErrorCapture,
  "workflow-automation-list": operations("workflow-automation"),
  "workflow-automation-edit": operations("workflow-automation"),
  "client-routing-list": clientRoutingCapture,
  "client-routing-edit": clientRoutingCapture,
  "client-routing-client-controls": clientRoutingCapture,
  "message-delivery-list": operations("message-delivery"),
  "message-delivery-detail": operations("message-delivery"),
  "message-delivery-review": operations("message-delivery"),
  "connections-list": connections,
  "connection-detail": connections,
  "connection-authorization": connections,
  "meta-signup-start": connections,
  "meta-signup-return": connections,
};
const platformCaptures = {
  "platform-console": platformCapture,
  "platform-stale-write": platformCapture,
  "platform-meta-routing": platformCapture,
};
const adminCaptures = {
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
  "meta-cost-period": metaCostCapture,
  "meta-cost-usage": metaCostCapture,
  "meta-cost-statements": metaCostCapture,
};
const captures = { ...applicationCaptures, ...platformCaptures, ...adminCaptures };
const captureSets = {
  "tenant-owner": applicationCaptures,
  "tenant-admin": adminCaptures,
  platform: platformCaptures,
};

export function journeyCapturePath(capture, viewport, theme, locale) {
  const entry = Object.hasOwn(captures, capture) ? captures[capture] : undefined;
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

function producer(entry, project, theme, applicationSpec) {
  return entry.producers?.[project] ?? {
    file: entry.file ?? applicationSpec,
    title: entry.title(theme),
  };
}

export function journeyCaptureProducers(locale, shard) {
  const applicationSpec = locale === "ar" ? "arabic.spec.ts" : "application.spec.ts";
  return Object.entries(captureSets[shard]).flatMap(([capture, entry]) =>
    Object.entries(entry.viewports).flatMap(([project, viewport]) =>
      entry.themes.map((theme) => ({
        path: journeyCapturePath(capture, viewport, theme, locale),
        ...producer(entry, project, theme, applicationSpec),
        project,
      })),
    ),
  );
}

export function journeyCapturePaths(locale, shard, cases = []) {
  if (shard === "tenant-admin") {
    return cases.flatMap(({ title, project }) =>
      Object.entries(adminCaptures).flatMap(([capture, entry]) =>
        Object.hasOwn(entry.viewports, project)
          ? entry.themes
              .filter((theme) => title === entry.title(theme))
              .map((theme) =>
                journeyCapturePath(
                  capture,
                  entry.viewports[project],
                  theme,
                  locale,
                ),
              )
          : [],
      ),
    );
  }
  const platform = shard === "platform";
  const ownerShard = shard === "tenant-owner";
  const ownerViewport = platform || ownerShard ? undefined : shard;
  if (ownerViewport !== undefined &&
    !Object.values(applicationCaptures).some(entry => Object.hasOwn(entry.viewports, ownerViewport))) {
    throw new Error(`Unknown journey capture shard: ${shard}`);
  }
  const captureSet = platform ? platformCaptures : applicationCaptures;
  const localeSpec = locale === "ar" ? "arabic.spec.ts" : "application.spec.ts";
  return Object.entries(captureSet).flatMap(([capture, entry]) =>
    Object.entries(entry.viewports).flatMap(([owner, viewport]) =>
      entry.themes
        .filter(theme => {
          if (ownerViewport !== undefined && ownerViewport !== owner) return false;
          if (!ownerShard) return true;
          const expected = producer(entry, owner, theme, localeSpec);
          return cases.some(({ project, file, title }) => project === owner &&
            file === (entry.matchCase || expected.file === publicSiteSpec ? expected.file : localeSpec) &&
            (!entry.matchCase || title === expected.title));
        })
        .map(theme => journeyCapturePath(capture, viewport, theme, locale)),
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
  if (partition) {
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
    paths = journeyCapturePaths(locale, kind, report.cases);
  } else {
    paths = journeyCapturePaths(locale, part);
  }
  const missing = paths.filter((path) => {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return !file?.isFile() || !file.size;
  });
  if (missing.length) {
    process.stderr.write(
      `Missing or empty journey captures:\n${missing.join("\n")}\n`,
    );
    process.exitCode = 1;
  } else if (paths.length) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `paths<<CAPTURES\n${paths.join("\n")}\nCAPTURES\n`,
    );
    process.stdout.write(`Verified ${paths.length} journey captures.\n`);
  }
}
