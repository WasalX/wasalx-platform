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

const applicationCaptures = {
  "workspace-access-ready": standardCapture,
  "tenant-shell": standardCapture,
  "tenant-shell-menu-open": { themes, viewports: { desktop: "mobile-390" } },
  "tenant-shell-collapsed-rail": { themes, viewports: { desktop: "tablet-820" } },
  "tenant-inbox": standardCapture,
  "tenant-cases": standardCapture,
  "tenant-settings": standardCapture,
  "tenant-settings-privacy": standardCapture,
  "tenant-groups": standardCapture,
  "tenant-groups-paused": { themes, viewports: { "mobile-390": "mobile-390" } },
  "invitation-incomplete": {
    ...standardCapture,
    themes: ["light", "dark-preview"],
  },
  "workflow-automation-list": standardCapture,
  "workflow-automation-edit": standardCapture,
  "client-routing-list": standardCapture,
  "client-routing-edit": standardCapture,
  "message-delivery-list": standardCapture,
  "message-delivery-detail": standardCapture,
  "connections-list": standardCapture,
  "connection-detail": standardCapture,
  "connection-authorization": standardCapture,
  "meta-signup-start": standardCapture,
  "meta-signup-return": standardCapture,
};
const platformCaptures = {
  "platform-console": standardCapture,
  "platform-stale-write": standardCapture,
};
const adminCaptures = {
  "support-access": standardCapture,
  "support-access-review": standardCapture,
  "support-teams": standardCapture,
  "team-access-members": standardCapture,
  "team-access-invite": standardCapture,
  "team-access-invite-email-rejected": standardCapture,
};
const captures = { ...applicationCaptures, ...platformCaptures, ...adminCaptures };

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

export function journeyCapturePaths(locale, shard, cases = []) {
  if (shard === "tenant-admin") {
    return cases.flatMap(({ title, project }) => {
      const theme = themes.find(
        (theme) => title === `${adminCaptureTitle} in ${theme}`,
      );
      return theme === undefined
        ? []
        : Object.keys(adminCaptures).map((capture) =>
            journeyCapturePath(capture, project, theme, locale),
          );
    });
  }
  const platform = shard === "platform";
  const ownerShard = shard === "tenant-owner";
  const ownerViewport = platform || ownerShard ? undefined : shard;
  if (ownerViewport !== undefined && !Object.hasOwn(standardViewports, ownerViewport)) {
    throw new Error(`Unknown journey capture shard: ${shard}`);
  }
  const captureSet = platform ? platformCaptures : applicationCaptures;
  return Object.entries(captureSet).flatMap(([capture, { themes, viewports }]) =>
    Object.entries(viewports).flatMap(([owner, viewport]) =>
      (ownerViewport === undefined || ownerViewport === owner) &&
      (!ownerShard ||
        cases.some(
          ({ project, file }) =>
            project === owner &&
            (capture === "invitation-incomplete"
              ? file === "public-site.spec.ts"
              : file === "application.spec.ts" || file === "arabic.spec.ts"),
        ))
        ? themes.map((theme) =>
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
