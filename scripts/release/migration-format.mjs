import { readdir, readFile } from "node:fs/promises";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/** Both formats sort naturally with legacy 0xxx revisions before UTC timestamps. */
export const migrationFilenamePattern =
  /^(?:0[0-9]{3}|20[0-9]{12})_[a-z0-9_]+\.sql$/u;
export const migrationFilenamePatternSource = migrationFilenamePattern.source;
export const migrationReviewFilenamePattern =
  /^(?:0[0-9]{3}|20[0-9]{12})_[a-z0-9_]+\.sql\.json$/u;
const checksumPattern = /^[0-9a-f]{64}$/u;

export function isMigrationFilename(name) {
  return typeof name === "string" && migrationFilenamePattern.test(name);
}

export function isMigrationReviewFilename(name) {
  return typeof name === "string" && migrationReviewFilenamePattern.test(name);
}

export function migrationKind(name) {
  if (!isMigrationFilename(name)) return null;
  return name.startsWith("20") ? "timestamp" : "legacy";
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
    const base = path?.split("/").at(-1) ?? "";
    if (!isMigrationReviewFilename(base))
      invalid(path || "migration review sidecar", "invalid sidecar filename");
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
      migration.checksum_sha256 &&
      reviews.get(name).sha256 !== migration.checksum_sha256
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
  const rows = migrations.map((migration) =>
    typeof migration === "string" ? null : migration,
  );
  if (!Array.isArray(ledger) || ledger.length === 0)
    invalid("migration ledger", "target migration revision is missing");
  const expectedLedger = ordered
    .slice(0, ledger.length)
    .map((name, index) => ({
      name,
      checksum_sha256: rows[index]?.checksum_sha256 ?? reviews[index]?.sha256,
    }));
  if (JSON.stringify(ledger) !== JSON.stringify(expectedLedger))
    invalid("migration ledger", "is not an exact candidate prefix");
  const pending = reviews.slice(ledger.length);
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
    ledger: expectedLedger,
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
    const names = await readdir(resolve(directory, sidecarDirectory));
    sidecars = await Promise.all(
      names.map(async (name) => ({
        path: `${sidecarDirectory}/${name}`,
        raw: await readFile(resolve(directory, sidecarDirectory, name)),
      })),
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
    sidecars = readdirSync(resolve(directory, sidecarDirectory)).map(
      (name) => ({
        path: `${sidecarDirectory}/${name}`,
        raw: readFileSync(resolve(directory, sidecarDirectory, name)),
      }),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { manifestEntries, sidecars };
}
