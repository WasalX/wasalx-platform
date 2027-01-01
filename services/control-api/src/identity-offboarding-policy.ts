export const DEFAULT_IDENTITY_OFFBOARDING_MAX_ATTEMPTS = 8;
export const MIN_IDENTITY_OFFBOARDING_MAX_ATTEMPTS = 1;
export const MAX_IDENTITY_OFFBOARDING_MAX_ATTEMPTS = 25;

export function identityOffboardingMaxAttemptsFromEnvironment(
  environment: Record<string, string | undefined> = process.env,
): number {
  const raw = environment.IDENTITY_OFFBOARDING_MAX_ATTEMPTS;
  if (raw === undefined || raw === "")
    return DEFAULT_IDENTITY_OFFBOARDING_MAX_ATTEMPTS;
  if (!/^\d+$/u.test(raw)) {
    throw new Error("IDENTITY_OFFBOARDING_MAX_ATTEMPTS must be an integer");
  }
  const attempts = Number(raw);
  if (
    !Number.isSafeInteger(attempts) ||
    attempts < MIN_IDENTITY_OFFBOARDING_MAX_ATTEMPTS ||
    attempts > MAX_IDENTITY_OFFBOARDING_MAX_ATTEMPTS
  ) {
    throw new Error(
      `IDENTITY_OFFBOARDING_MAX_ATTEMPTS must be between ${MIN_IDENTITY_OFFBOARDING_MAX_ATTEMPTS} and ${MAX_IDENTITY_OFFBOARDING_MAX_ATTEMPTS}`,
    );
  }
  return attempts;
}
