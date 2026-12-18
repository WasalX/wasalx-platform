import test from "node:test";
import {
  checkManifestVerdicts,
  manifestFixture,
} from "./hosted-ci-critical-review-manifest-fixture.mjs";

test("critical review requires verdicts for changed scripts and exact JSON values", async (t) => {
  const {
    run,
    missing,
    manifestChange,
    baseManifest,
    manifestLines,
    baseManifestLines,
    crlfConfigLines,
    crlfRemoval,
    crlfRemovalFile,
    normalizedRemovalPatch,
    scriptEdit,
    serviceScriptEdit,
  } = await manifestFixture(t);

  await checkManifestVerdicts(t, run, missing, [
    ["scripts change", scriptEdit],
    ["workspace service scripts.build change", serviceScriptEdit],
    [
      "workspace package exports key reorder",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          exports: {
            ".": { default: "./dist/index.cjs", import: "./dist/index.mjs" },
          },
        }),
        { filename: "packages/core/package.json" },
      ),
    ],
    [
      "private true to 1",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          private: 1,
        }),
      ),
    ],
    [
      "private true to 1.0",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('"private": true,', '"private": 1.0,'),
        ),
      ),
    ],
    [
      "nested false to 0",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          prettier: { ...baseManifest.prettier, semi: 0 },
        }),
      ),
    ],
    [
      "nested int 2 to float 2.0",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('"tabWidth": 2', '"tabWidth": 2.0'),
        ),
      ),
    ],
    [
      "nested zero to negative zero",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('"offset": 0', '"offset": -0'),
        ),
      ),
    ],
    [
      "escaped config key",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('"config":', String.raw`"co\u006efig":`),
        ),
      ),
    ],
    [
      "LF to CRLF inside a config value",
      manifestChange(baseManifestLines, crlfConfigLines),
    ],
    ["CRLF to LF inside a config value with a dependency bump", crlfRemoval],
    [
      "CRLF removal hidden by a normalized patch with a dependency bump",
      {
        ...crlfRemoval,
        files: [{ ...crlfRemovalFile, patch: normalizedRemovalPatch }],
      },
    ],
    [
      "bare CR inside a config value",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('"offset": 0', '"offset":\r0'),
        ),
      ),
    ],
    [
      "tab indentation inside a config value",
      manifestChange(
        baseManifestLines,
        baseManifestLines.map((line) =>
          line.replace('    "offset":', '\t"offset":'),
        ),
      ),
    ],
    [
      "reordered exports keys",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          exports: {
            ".": { default: "./dist/index.cjs", import: "./dist/index.mjs" },
          },
        }),
      ),
    ],
  ]);
});
