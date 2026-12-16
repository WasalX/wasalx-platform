import { createCriticalReviewHarness } from "./hosted-ci-support.mjs";

export async function manifestFixture(t) {
  const {
    run,
    missing,
    stale,
    base,
    head,
    reviewedTree,
    queuedCommit,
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
  return {
    baseSnapshot: {
      [origin + "/git/commits/" + base]: queuedCommit(base, reviewedTree),
    },
    run,
    missing,
    stale,
    installed,
    baseDirectory,
    candidateDirectory,
    priorGo,
    file,
    blobEndpoint,
    manifestBlob,
    manifestChange,
    baseManifest,
    serviceManifestPath,
    serviceManifest,
    manifestLines,
    baseManifestLines,
    serviceManifestLines,
    crlfConfigLines,
    bumpReact,
    dependencyBumpLines,
    dependencyBlob,
    crlfRemoval,
    crlfRemovalFile,
    normalizedRemovalPatch,
    scriptEditLines,
    scriptEdit,
    serviceScriptEdit,
  };
}

export async function checkManifestVerdicts(t, run, missing, cases) {
  for (const [name, input] of cases) {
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
}
