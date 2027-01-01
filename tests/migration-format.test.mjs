import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postgresMigrationFiles } from "../scripts/postgres-template-runner.mjs";
import {
  isMigrationFilename,
  migrationKind,
  mergeMigrationReviews,
  migrationPolicy,
  parseMigrationReview,
  readMigrationReviews,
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
  assert.equal(migrationKind("2000_probe.sql"), "legacy");
  assert.equal(migrationKind("20261230093000_a.sql"), "timestamp");
  assert.equal(isMigrationFilename("12345_invalid_transition.sql"), false);
  assert.equal(isMigrationFilename("202612300930_add_foo.sql"), false);
  assert.deepEqual([legacy, timestamp].sort(), [legacy, timestamp]);
});

test("PostgreSQL orders same-second migrations by full filename after legacy migrations", () => {
  const names = [
    "0289_legacy.sql",
    "20261230090000_a.sql",
    "20261230093000_a.sql",
    "20261230093000_b.sql",
  ];
  const ordered = postgresMigrationFiles([...names].reverse());
  assert.deepEqual(ordered, names);
  assert(ordered.slice(1).every((name) => migrationKind(name) === "timestamp"));
});

test("PostgreSQL rejects repeated legacy numbers, repeated filenames and invalid paths", () => {
  for (const number of ["0289", "2000"]) {
    assert.throws(
      () => postgresMigrationFiles([`${number}_a.sql`, `${number}_b.sql`]),
      /duplicate migration ID/u,
    );
  }
  assert.throws(
    () => postgresMigrationFiles([timestamp, timestamp]),
    /duplicate migration ID/u,
  );
  for (const invalid of [`../${timestamp}`, "202612300930_bad.sql"]) {
    assert.throws(
      () => postgresMigrationFiles([legacy, invalid]),
      /invalid migration filename/u,
    );
  }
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

test("timestamp migrations use checksum-verified set difference after parallel merges", () => {
  for (const first of ["20261230090000_a.sql", "20261230093000_a.sql"]) {
    checkParallelMigrations(first);
  }
});

function checkParallelMigrations(first) {
  const parallel = [
    { name: first, checksum_sha256: "c".repeat(64) },
    { name: "20261230093000_b.sql", checksum_sha256: "d".repeat(64) },
  ];
  const reviews = mergeMigrationReviews(parallel, {
    manifestEntries: parallel.map(({ name, checksum_sha256 }) => ({
      file: name,
      sha256: checksum_sha256,
      destructive: name.endsWith("_b.sql"),
    })),
  });
  const applied = [
    { name: parallel[1].name, checksum_sha256: parallel[1].checksum_sha256 },
  ];
  assert.deepEqual(migrationPolicy(parallel, reviews, applied), {
    reviewed: true,
    destructive: false,
    ledger: applied,
    pending: 1,
  });
  assert.throws(
    () =>
      migrationPolicy(parallel, reviews, [
        { ...applied[0], checksum_sha256: "e".repeat(64) },
      ]),
    /checksum mismatch/u,
  );
  assert.throws(
    () =>
      migrationPolicy(parallel, reviews, [
        { name: "20261230080000_missing.sql", checksum_sha256: "d".repeat(64) },
      ]),
    /missing from candidate/u,
  );
}

test("migration review sidecars reject traversal, nested entries, and empty checksums", () => {
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [
          {
            path: "scripts/release/migration-reviews/../20261230093000_add_foo_a1b2.sql.json",
            value: sidecar(timestamp).value,
          },
        ],
      }),
    /invalid sidecar filename or path/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [
          {
            path: "scripts/release/migration-reviews/nested/20261230093000_add_foo_a1b2.sql.json",
            value: sidecar(timestamp).value,
          },
        ],
      }),
    /invalid sidecar filename or path/u,
  );
  assert.throws(
    () =>
      mergeMigrationReviews(migrations, {
        manifestEntries: [manifest[0]],
        sidecars: [sidecar(timestamp, "")],
      }),
    /SHA-256/u,
  );
});

test("corrupt migration manifest fails closed even with a valid sidecar", async () => {
  const root = await mkdtemp(join(tmpdir(), "migration-reviews-"));
  try {
    await mkdir(join(root, "scripts/release/migration-reviews"), {
      recursive: true,
    });
    await writeFile(join(root, "scripts/release/migration-reviewed.json"), "[");
    await writeFile(
      join(
        root,
        "scripts/release/migration-reviews/20261230093000_add_foo_a1b2.sql.json",
      ),
      JSON.stringify(sidecar(timestamp).value),
    );
    await assert.rejects(() => readMigrationReviews(root), /malformed JSON/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
