import assert from "node:assert/strict";
import test from "node:test";
import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

test("critical review checks package.json manifest diffs and first installation", async (t) => {
  const {
    run,
    missing,
    stale,
    base,
    head,
    origin,
    installed,
    baseDirectory,
    candidateDirectory,
    priorGo,
    file,
    tree,
    blobEndpoint,
    gitBlob,
  } = await createCriticalReviewHarness(t);

  const manifestBlob = (lines) => gitBlob(lines.join("\n") + "\n");
  const manifestChange = (
    beforeLines,
    afterLines,
    {
      filename = "package.json",
      beforeBlobResponse = {},
      blobResponse = {},
      fileOverride = {},
    } = {},
  ) => {
    const mergeBase = "3".repeat(40);
    const mergeBaseTree = "4".repeat(40);
    const hunkLines = [
      ...beforeLines.map((line) => "-" + line),
      ...afterLines.map((line) => "+" + line),
    ];
    const beforeBlob = manifestBlob(beforeLines);
    const headBlob = manifestBlob(afterLines);
    return {
      files: [
        {
          filename,
          status: "modified",
          sha: headBlob.sha,
          additions: afterLines.length,
          deletions: beforeLines.length,
          patch: [
            `@@ -1,${beforeLines.length} +1,${afterLines.length} @@`,
            ...hunkLines,
          ].join("\n"),
          ...fileOverride,
        },
      ],
      current: [{ ...file(headBlob.sha), path: filename }],
      override: {
        [origin + "/compare/" + base + "..." + head + "?per_page=1"]: {
          merge_base_commit: { sha: mergeBase },
        },
        [origin + "/git/commits/" + mergeBase]: {
          sha: mergeBase,
          tree: { sha: mergeBaseTree },
        },
        [origin + "/git/trees/" + mergeBaseTree + "?recursive=1"]: tree(
          mergeBaseTree,
          [{ ...file(beforeBlob.sha), path: filename }],
        ),
        [blobEndpoint(beforeBlob.sha)]: {
          ...beforeBlob,
          ...beforeBlobResponse,
        },
        [blobEndpoint(headBlob.sha)]: { ...headBlob, ...blobResponse },
      },
    };
  };
  const baseManifest = {
    name: "fixture",
    description: "Café fixture",
    private: true,
    packageManager: "pnpm@11.21.0",
    engines: { node: ">=22.23.4" },
    exports: {
      ".": { import: "./dist/index.mjs", default: "./dist/index.cjs" },
    },
    scripts: { lint: "eslint .", test: "node --test" },
    config: { offset: 0 },
    dependencies: { react: "19.3.1" },
    devDependencies: { eslint: "9.39.4" },
    prettier: { endOfLine: "auto", semi: false, tabWidth: 2 },
    stylelint: { extends: "stylelint-config-standard" },
  };
  const serviceManifestPath = "services/control-api/package.json";
  const serviceManifest = {
    name: "@wasalx/control-api",
    private: true,
    scripts: { build: "tsc -p tsconfig.json", start: "node dist/cli.js serve" },
    dependencies: { fastify: "5.12.8" },
  };
  const manifestLines = (value) => JSON.stringify(value, null, 2).split("\n");
  const baseManifestLines = manifestLines(baseManifest);
  const serviceManifestLines = manifestLines(serviceManifest);
  const crlfConfigLines = baseManifestLines.map((line) =>
    line === '  "config": {' ? line + "\r" : line,
  );
  const bumpReact = (lines) =>
    lines.map((line) => line.replace('"react": "19.3.1"', '"react": "19.3.2"'));
  const dependencyBumpLines = bumpReact(baseManifestLines);
  const dependencyBlob = manifestBlob(dependencyBumpLines);
  const crlfRemoval = manifestChange(
    crlfConfigLines,
    bumpReact(baseManifestLines),
  );
  const [crlfRemovalFile] = crlfRemoval.files;
  const normalizedRemovalPatch = crlfRemovalFile.patch.replaceAll("\r\n", "\n");

  for (const [name, input] of [
    [
      "dependencies bump",
      manifestChange(baseManifestLines, dependencyBumpLines),
    ],
    [
      "dependencies bump with unchanged CRLF in a config value",
      manifestChange(crlfConfigLines, bumpReact(crlfConfigLines)),
    ],
    [
      "devDependencies bump",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          devDependencies: { eslint: "9.39.5" },
        }),
      ),
    ],
    [
      "optionalDependencies and peerDependenciesMeta update",
      manifestChange(
        baseManifestLines,
        manifestLines({
          ...baseManifest,
          optionalDependencies: { fsevents: "2.3.3" },
          peerDependencies: { react: "^19.0.0" },
          peerDependenciesMeta: { react: { optional: true } },
        }),
      ),
    ],
    [
      "workspace service dependencies bump",
      manifestChange(
        serviceManifestLines,
        manifestLines({
          ...serviceManifest,
          dependencies: { fastify: "5.12.9" },
        }),
        { filename: serviceManifestPath },
      ),
    ],
  ]) {
    for (const queue of [false, true]) {
      await t.test(
        `package.json ${name} passes without a verdict${queue ? " in queue" : " on PR"}`,
        () =>
          run({
            ...input,
            queue,
            failure: "comments",
          }),
      );
    }
  }

  const scriptEditLines = manifestLines({
    ...baseManifest,
    scripts: { ...baseManifest.scripts, lint: "true" },
  });
  const scriptEdit = manifestChange(baseManifestLines, scriptEditLines);
  const serviceScriptEdit = manifestChange(
    serviceManifestLines,
    manifestLines({
      ...serviceManifest,
      scripts: { ...serviceManifest.scripts, build: "true" },
    }),
    { filename: serviceManifestPath },
  );
  for (const [name, input, expected] of [
    [
      "mismatched head blob content",
      manifestChange(baseManifestLines, scriptEditLines, {
        blobResponse: { content: dependencyBlob.content },
      }),
      /Git blob contents did not match/u,
    ],
    [
      "mismatched merge-base blob content",
      manifestChange(scriptEditLines, dependencyBumpLines, {
        beforeBlobResponse: {
          content: manifestBlob(baseManifestLines).content,
        },
      }),
      /Git blob contents did not match/u,
    ],
    [
      "changed-file blob disagrees with the head tree",
      {
        ...scriptEdit,
        files: [{ ...scriptEdit.files[0], sha: dependencyBlob.sha }],
        override: {
          ...scriptEdit.override,
          [blobEndpoint(dependencyBlob.sha)]: dependencyBlob,
        },
      },
      /PR file blob does not match the head tree/u,
    ],
  ]) {
    for (const queue of [false, true]) {
      await t.test(
        `package.json ${name} blocks admission${queue ? " in queue" : " on PR"}`,
        () =>
          run({
            ...input,
            queue,
            comments: [],
            expected,
          }),
      );
    }
  }
  for (const [name, input] of [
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
  ]) {
    for (const queue of [false, true]) {
      await t.test(
        `package.json ${name} requires a verdict${queue ? " in queue" : " on PR"}`,
        () =>
          run({
            ...input,
            queue,
            comments: [],
            expected: missing,
          }),
      );
    }
  }
  await t.test(
    "package.json script edit passes with GO and rejects later edits",
    async () => {
      await run(scriptEdit);
      await run({
        ...scriptEdit,
        comments: [[priorGo]],
        earlier: [
          {
            ...file(manifestBlob(baseManifestLines).sha),
            path: "package.json",
          },
        ],
        expected: stale,
      });
      await run(serviceScriptEdit);
      await run({
        ...serviceScriptEdit,
        comments: [[priorGo]],
        earlier: [
          {
            ...file(manifestBlob(serviceManifestLines).sha),
            path: serviceManifestPath,
          },
        ],
        expected: stale,
      });
    },
  );

  await t.test("a lockfile-only update passes without a verdict", () =>
    run({
      files: [{ filename: "pnpm-lock.yaml", status: "modified" }],
      failure: "comments",
    }),
  );
  await t.test(
    "tsconfig.package.json is not treated as a package.json manifest",
    () =>
      run({
        files: [
          {
            filename: "packages/core/tsconfig.package.json",
            status: "modified",
          },
        ],
        failure: "comments",
      }),
  );

  await t.test(
    "the first installation requires both files and manual workflow review",
    async () => {
      const override = { [baseDirectory]: [], [candidateDirectory]: installed };
      const output = await run({ override });
      assert.match(output, /^Python 3\./mu);
      assert.match(output, /requires manual workflow review/u);
      await run({
        override: { ...override, [candidateDirectory]: installed.slice(0, 1) },
        expected: 1,
      });
    },
  );
});
