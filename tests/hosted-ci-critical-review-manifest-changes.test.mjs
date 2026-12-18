import test from "node:test";
import {
  checkManifestVerdicts,
  manifestFixture,
} from "./hosted-ci-critical-review-manifest-fixture.mjs";

test("critical review requires verdicts for manifest config and file changes", async (t) => {
  const {
    run,
    missing,
    manifestChange,
    baseManifest,
    serviceManifestPath,
    manifestLines,
    baseManifestLines,
  } = await manifestFixture(t);

  await checkManifestVerdicts(t, run, missing, [
    [
      "non-boolean peerDependenciesMeta optional flag",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          peerDependenciesMeta: { react: { optional: 1 } },
        }),
      ),
    ],
    [
      "dependencies plus scripts change",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          dependencies: { react: "19.3.2" },
          scripts: { ...baseManifest.scripts, test: "true" },
        }),
      ),
    ],
    [
      "prettier config change",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          prettier: { ...baseManifest.prettier, endOfLine: "lf" },
        }),
      ),
    ],
    [
      "stylelint config change",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          stylelint: { rules: {} },
        }),
      ),
    ],
    [
      "packageManager change",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          packageManager: "pnpm@11.22.0",
        }),
      ),
    ],
    [
      "engines change",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          engines: { node: ">=24.0.0" },
        }),
      ),
    ],
    [
      "new top-level config field",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          overrides: { react: "19.3.2" },
        }),
      ),
    ],
    [
      "invalid dependency spec type",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          dependencies: { react: 123 },
        }),
      ),
    ],
    [
      "duplicate JSON key",
      manifestChange(baseManifestLines, [
        "{",
        '  "name": "fixture",',
        '  "scripts": { "lint": "eslint .", "test": "node --test" },',
        '  "scripts": { "lint": "true" },',
        '  "dependencies": { "react": "19.3.2" }',
        "}",
      ]),
    ],
    ["malformed JSON", manifestChange(baseManifestLines, ["{ invalid"])],
    [
      "unexpected blob encoding",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          dependencies: { react: "19.3.2" },
        }),
        { blobResponse: { encoding: "utf-8" } },
      ),
    ],
    [
      "omitted patch",
      {
        files: [
          {
            filename: "package.json",
            status: "modified",
            additions: 1,
            deletions: 1,
          },
        ],
      },
    ],
    [
      "partial patch",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          dependencies: { react: "19.3.2" },
        }),
        { fileOverride: { additions: baseManifestLines.length + 1 } },
      ),
    ],
    [
      "deleted package.json",
      { files: [{ filename: "package.json", status: "removed" }] },
    ],
    [
      "renamed package.json",
      {
        files: [
          {
            filename: "manifest.json",
            previous_filename: "package.json",
            status: "renamed",
          },
        ],
      },
    ],
    [
      "deleted workspace package.json",
      { files: [{ filename: serviceManifestPath, status: "removed" }] },
    ],
  ]);
});
