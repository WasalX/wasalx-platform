import assert from "node:assert/strict";
import test from "node:test";
import { manifestFixture } from "./hosted-ci-critical-review-manifest-fixture.mjs";

test("critical review checks package.json admission and first installation", async (t) => {
  const {
    run,
    missing,
    baseSnapshot,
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
    scriptEditLines,
    scriptEdit,
    serviceScriptEdit,
  } = await manifestFixture(t);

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
    "tsconfig.package.json and suffixed package.json files are not treated as package.json manifests",
    async () => {
      const output = await run({
        override: baseSnapshot,
        files: [
          {
            filename: "packages/core/tsconfig.package.json",
            status: "modified",
          },
        ],
        comments: [],
        expected: missing,
      });
      assert.doesNotMatch(
        output,
        /Package manifest changes requiring independent review:/u,
      );
      await run({
        override: baseSnapshot,
        files: [
          {
            filename: "packages/core/custom.package.json",
            status: "modified",
          },
        ],
        failure: "comments",
      });
    },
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
