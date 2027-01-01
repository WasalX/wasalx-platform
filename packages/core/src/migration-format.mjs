import { readdir, readFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Both formats sort naturally with legacy 0xxx revisions before UTC timestamps. */
export const migrationFilenamePattern =
  /^(?:[0-9]{4}|20[0-9]{12})_[a-z0-9_]+\.sql$/u;
export const migrationFilenamePatternSource = migrationFilenamePattern.source;
export const migrationReviewFilenamePattern =
  /^(?:[0-9]{4}|20[0-9]{12})_[a-z0-9_]+\.sql\.json$/u;
const timestampMigrationFilenamePattern = /^20[0-9]{12}_[a-z0-9_]+\.sql$/u;
const checksumPattern = /^[0-9a-f]{64}$/u;

export function isMigrationFilename(name) {
  return typeof name === "string" && migrationFilenamePattern.test(name);
}

export function isMigrationReviewFilename(name) {
  return typeof name === "string" && migrationReviewFilenamePattern.test(name);
}

export function migrationKind(name) {
  if (!isMigrationFilename(name)) return null;
  return timestampMigrationFilenamePattern.test(name) ? "timestamp" : "legacy";
}

export function sortMigrationNames(names) {
  return [...names].filter(isMigrationFilename).sort();
}

function invalid(source, detail) {
  throw new Error(`${source}: ${detail}`);
}

export function parseMigrationReview(value, source = "migration review") {
  let entry = value;
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    try {
      entry = JSON.parse(value.toString("utf8"));
    } catch {
      throw new SyntaxError(`${source}: malformed JSON`);
    }
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    invalid(source, "review must be an object");
  const { file, sha256, destructive } = entry;
  if (!isMigrationFilename(file))
    invalid(source, `invalid migration filename: ${String(file)}`);
  if (typeof sha256 !== "string" || !checksumPattern.test(sha256))
    invalid(
      source,
      `${file}: SHA-256 must be 64 lowercase hexadecimal characters`,
    );
  if (typeof destructive !== "boolean")
    invalid(source, `${file}: destructive must be boolean`);
  return { file, sha256, destructive };
}

export function parseMigrationReviewManifest(
  value,
  source = "migration-reviewed.json",
) {
  let entries = value;
  if (typeof value === "string" || Buffer.isBuffer(value)) {
    try {
      entries = JSON.parse(value.toString("utf8"));
    } catch {
      throw new SyntaxError(`${source}: malformed JSON`);
    }
  }
  if (!Array.isArray(entries))
    invalid(source, "review manifest must be an array");
  return entries.map((entry, index) =>
    parseMigrationReview(entry, `${source}[${index}]`),
  );
}

export function mergeMigrationReviews(
  migrations,
  { manifestEntries = [], sidecars = [] } = {},
) {
  const names = migrations.map((migration) =>
    typeof migration === "string" ? migration : migration.name,
  );
  if (names.some((name) => !isMigrationFilename(name)))
    invalid("migrations", "contains an invalid migration filename");
  const known = new Set(names);
  const reviews = new Map();
  const add = (entry, source) => {
    const parsed = parseMigrationReview(entry, source);
    if (!known.has(parsed.file))
      invalid(source, `orphan review for ${parsed.file}`);
    if (reviews.has(parsed.file))
      invalid(source, `duplicate reviewed migration entry: ${parsed.file}`);
    reviews.set(parsed.file, parsed);
  };
  for (const [index, entry] of manifestEntries.entries())
    add(entry, `migration-reviewed.json[${index}]`);
  for (const sidecar of sidecars) {
    const path = typeof sidecar === "string" ? sidecar : sidecar.path;
    const segments = typeof path === "string" ? path.split("/") : [];
    const base = segments.at(-1) ?? "";
    if (
      segments.length !== 4 ||
      segments[0] !== "scripts" ||
      segments[1] !== "release" ||
      segments[2] !== "migration-reviews" ||
      segments.some(
        (segment) => segment === "" || segment === "." || segment === "..",
      ) ||
      !isMigrationReviewFilename(base)
    )
      invalid(
        path || "migration review sidecar",
        "invalid sidecar filename or path",
      );
    const expected = base.slice(0, -".json".length);
    const value =
      typeof sidecar === "string"
        ? sidecar
        : (sidecar.value ?? sidecar.raw ?? sidecar.entry);
    const parsed = parseMigrationReview(value, path);
    if (parsed.file !== expected)
      invalid(path, `file does not match sidecar path, expected ${expected}`);
    add(parsed, path);
  }
  for (const name of names) {
    if (!reviews.has(name))
      invalid("migration reviews", `missing review for ${name}`);
    const migration = migrations.find(
      (item) => (typeof item === "string" ? item : item.name) === name,
    );
    if (
      typeof migration !== "string" &&
      (typeof migration.checksum_sha256 !== "string" ||
        !checksumPattern.test(migration.checksum_sha256) ||
        reviews.get(name).sha256 !== migration.checksum_sha256)
    ) {
      invalid(
        "migration reviews",
        `${name}: reviewed migration SHA-256 mismatch`,
      );
    }
  }
  return names.map((name) => reviews.get(name));
}

export function migrationPolicy(
  migrations,
  reviews,
  ledger,
  { pendingOnly = true } = {},
) {
  const ordered = migrations.map((migration) =>
    typeof migration === "string" ? migration : migration.name,
  );
  const rows = new Map(
    migrations.map((migration) => [
      typeof migration === "string" ? migration : migration.name,
      typeof migration === "string" ? undefined : migration,
    ]),
  );
  if (!Array.isArray(ledger) || ledger.length === 0)
    invalid("migration ledger", "target migration revision is missing");
  const reviewByName = new Map(reviews.map((entry) => [entry.file, entry]));
  const candidateLegacy = ordered.filter(
    (name) => migrationKind(name) === "legacy",
  );
  const appliedNames = new Set();
  for (const row of ledger) {
    if (!row || typeof row.name !== "string" || appliedNames.has(row.name))
      invalid(
        "migration ledger",
        "contains duplicate or invalid migration rows",
      );
    const candidate = rows.get(row.name);
    if (!candidate)
      invalid(
        "migration ledger",
        `applied migration ${row.name} is missing from candidate`,
      );
    const checksum =
      candidate?.checksum_sha256 ?? reviewByName.get(row.name)?.sha256;
    if (typeof checksum !== "string" || row.checksum_sha256 !== checksum)
      invalid(
        "migration ledger",
        `applied migration ${row.name} has a checksum mismatch`,
      );
    appliedNames.add(row.name);
  }
  const appliedLegacy = ordered.filter(
    (name) => migrationKind(name) === "legacy" && appliedNames.has(name),
  );
  const expectedLegacy = candidateLegacy.slice(0, appliedLegacy.length);
  if (appliedLegacy.some((name, index) => name !== expectedLegacy[index]))
    invalid(
      "migration ledger",
      "legacy migrations are not an exact candidate prefix",
    );
  const pending = ordered
    .filter((name) => !appliedNames.has(name))
    .map((name) => reviewByName.get(name));
  if (pending.some((entry) => !entry))
    invalid("migration reviews", "candidate migration review is missing");
  if (pendingOnly) {
    const destructive = pending.find((entry) => entry.destructive);
    if (destructive)
      invalid(
        "migration reviews",
        `${destructive.file}: flagged destructive in reviewed migration ledger`,
      );
  }
  return {
    reviewed: true,
    destructive: pending.some((entry) => entry.destructive),
    ledger: ledger.map(({ name, checksum_sha256 }) => ({
      name,
      checksum_sha256,
    })),
    pending: pending.length,
  };
}

export async function readMigrationReviews(
  directory,
  {
    manifestPath = "scripts/release/migration-reviewed.json",
    sidecarDirectory = "scripts/release/migration-reviews",
  } = {},
) {
  let manifestEntries = [];
  try {
    manifestEntries = parseMigrationReviewManifest(
      await readFile(resolve(directory, manifestPath)),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let sidecars = [];
  try {
    const entries = await readdir(resolve(directory, sidecarDirectory), {
      withFileTypes: true,
    });
    sidecars = await Promise.all(
      entries.map(async (entry) => {
        if (!entry.isFile() || !isMigrationReviewFilename(entry.name))
          invalid(
            sidecarDirectory,
            `unexpected migration review entry: ${entry.name}`,
          );
        const path = `${sidecarDirectory}/${entry.name}`;
        return { path, raw: await readFile(resolve(directory, path)) };
      }),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { manifestEntries, sidecars };
}

export function readMigrationReviewsSync(
  directory,
  {
    manifestPath = "scripts/release/migration-reviewed.json",
    sidecarDirectory = "scripts/release/migration-reviews",
  } = {},
) {
  let manifestEntries = [];
  try {
    manifestEntries = parseMigrationReviewManifest(
      readFileSync(resolve(directory, manifestPath)),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  let sidecars = [];
  try {
    sidecars = readdirSync(resolve(directory, sidecarDirectory), {
      withFileTypes: true,
    }).map((entry) => {
      if (!entry.isFile() || !isMigrationReviewFilename(entry.name))
        invalid(
          sidecarDirectory,
          `unexpected migration review entry: ${entry.name}`,
        );
      const path = `${sidecarDirectory}/${entry.name}`;
      return { path, raw: readFileSync(resolve(directory, path)) };
    });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { manifestEntries, sidecars };
}
