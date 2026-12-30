export const migrationFilenamePattern: RegExp;
export const migrationFilenamePatternSource: string;
export const migrationReviewFilenamePattern: RegExp;
export function isMigrationFilename(name: unknown): name is string;
export function isMigrationReviewFilename(name: unknown): name is string;
export function migrationKind(name: unknown): "legacy" | "timestamp" | null;
export function sortMigrationNames(names: Iterable<string>): string[];
export function parseMigrationReview(
  value: unknown,
  source?: string,
): { file: string; sha256: string; destructive: boolean };
export function parseMigrationReviewManifest(
  value: unknown,
  source?: string,
): Array<{ file: string; sha256: string; destructive: boolean }>;
export function mergeMigrationReviews(
  migrations: Array<string | { name: string }>,
  options?: { manifestEntries?: unknown[]; sidecars?: unknown[] },
): Array<{ file: string; sha256: string; destructive: boolean }>;
export function migrationPolicy(
  migrations: Array<string | { name: string; checksum_sha256?: string }>,
  reviews: Array<{ file: string; sha256: string; destructive: boolean }>,
  ledger: Array<{ name: string; checksum_sha256: string }>,
  options?: { pendingOnly?: boolean },
): {
  reviewed: true;
  destructive: boolean;
  ledger: Array<{ name: string; checksum_sha256: string }>;
  pending: number;
};
export function readMigrationReviews(
  directory: string,
  options?: object,
): Promise<{ manifestEntries: unknown[]; sidecars: unknown[] }>;
export function readMigrationReviewsSync(
  directory: string,
  options?: object,
): { manifestEntries: unknown[]; sidecars: unknown[] };
