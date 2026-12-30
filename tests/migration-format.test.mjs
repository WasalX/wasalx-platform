import assert from "node:assert/strict";
import test from "node:test";
import {
  isMigrationFilename,
  mergeMigrationReviews,
  migrationPolicy,
  parseMigrationReview,
} from "../scripts/release/migration-format.mjs";

const legacy = "0289_omnichannel_messaging_privacy.sql";
const timestamp = "20261230093000_add_foo_a1b2.sql";
const migrations = [
  { name: legacy, checksum_sha256: "a".repeat(64) },
  { name: timestamp, checksum_sha256: "b".repeat(64) },
];
const manifest = migrations.map(({ name, checksum_sha256 }) => ({
  file: name,
  sha256: checksum_sha256,
  destructive: false,
}));

function sidecar(file, sha256 = "b".repeat(64), destructive = false) {
  return {
    path: `scripts/release/migration-reviews/${file}.json`,
    value: { file, sha256, destructive },
  };
}

test("migration filenames support legacy and UTC timestamp formats with legacy-first ordering", () => {
  assert.equal(isMigrationFilename(legacy), true);
  assert.equal(isMigrationFilename(timestamp), true);
  assert.equal(isMigrationFilename("1234_invalid_transition.sql"), false);
  assert.equal(isMigrationFilename("202612300930_add_foo.sql"), false);
  assert.deepEqual([legacy, timestamp].sort(), [legacy, timestamp]);
});

test("dual review loading rejects duplicate, malformed, mismatched, orphan and checksum-invalid sidecars", () => {
  const timestampOnly = [migrations[1]];
  assert.deepEqual(
    mergeMigrationReviews(migrations, {
      manifestEntries: [manifest[0]],
      sidecars: [sidecar(timestamp)],
    }),
    manifest,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: manifest,
        sidecars: [sidecar(timestamp)],
      }),
    /duplicate reviewed migration entry/u,
  );
  assert.throws(() => parseMigrationReview("{", "sidecar"), /malformed JSON/u);
  assert.throws(
    () => mergeMigrationReviews(timestampOnly, { sidecars: [sidecar(legacy)] }),
    /file does not match sidecar path|orphan review/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [
          {
            path: "scripts/release/migration-reviews/wrong.sql.json",
            value: sidecar(timestamp).value,
          },
        ],
      }),
    /invalid sidecar filename|file does not match sidecar path/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [sidecar("unknown_thing.sql")],
      }),
    /invalid sidecar filename/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [sidecar(timestamp, "c".repeat(64))],
      }),
    /missing review|SHA-256/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [sidecar(timestamp, "b".repeat(64), "false")],
      }),
    /destructive must be boolean/u,
  );
});

test("migration policy preserves the wasalx-ops native-guard shape and rejects destructive pending work", () => {
  const reviews = mergeMigrationReviews(migrations, {
    manifestEntries: manifest,
  });
  const policy = migrationPolicy(migrations, reviews, [migrations[0]]);
  assert.deepEqual(policy, {
    reviewed: true,
    destructive: false,
    ledger: [migrations[0]],
    pending: 1,
  });
  assert.throws(
    () =>
      migrationPolicy(
        migrations,
        mergeMigrationReviews(migrations, {
          manifestEntries: [manifest[0], { ...manifest[1], destructive: true }],
        }),
        [migrations[0]],
      ),
    /flagged destructive in reviewed migration ledger/u,
  );
});
