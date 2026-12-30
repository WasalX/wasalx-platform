// Fixture locale lanes own disjoint role servers and state directories.
export function partitionSpecFiles(specFiles, workerCount = 2) {
  if (
    !Array.isArray(specFiles) ||
    !specFiles.length ||
    !Number.isSafeInteger(workerCount) ||
    workerCount < 1
  )
    throw new Error("Application E2E spec files and worker count are invalid");
  const count = Math.min(workerCount, specFiles.length);
  const partitions = Array.from({ length: count }, () => []);
  for (const [index, spec] of specFiles.entries()) {
    if (typeof spec !== "string" || !spec)
      throw new Error("Application E2E spec files must be non-empty strings");
    partitions[index % count].push(spec);
  }
  const flattened = partitions.flat();
  if (
    flattened.length !== specFiles.length ||
    new Set(flattened).size !== specFiles.length
  )
    throw new Error(
      "Application E2E spec partition dropped or duplicated a spec",
    );
  return partitions;
}

function validateWorkerCount(workerCount, isolatedFixtures) {
  if (
    !Number.isSafeInteger(workerCount) ||
    workerCount < 1 ||
    (!isolatedFixtures && workerCount !== 1)
  )
    throw new Error(
      "Application E2E worker count is invalid for the selected server mode",
    );
}

export function roleWorkerPort(
  locales,
  roles,
  basePort,
  localeIndex,
  roleIndex,
  workerIndex,
  workerCount = 1,
  isolatedFixtures = true,
) {
  const stride = roles.length * workerCount;
  return (
    basePort +
    (isolatedFixtures ? localeIndex * stride : 0) +
    roleIndex * workerCount +
    workerIndex
  );
}

export function validateRoleSuites(
  locales,
  roles,
  basePort,
  isolatedFixtures = true,
  workerCount = 1,
) {
  if (
    !roles.length ||
    new Set(roles).size !== roles.length ||
    !locales.length ||
    new Set(locales).size !== locales.length
  )
    throw new Error("Application E2E roles and locales must be unique");
  validateWorkerCount(workerCount, isolatedFixtures);
  const portCount =
    roles.length * (isolatedFixtures ? locales.length : 1) * workerCount;
  if (
    !Number.isSafeInteger(basePort) ||
    basePort < 1024 ||
    basePort + portCount - 1 > 65535
  )
    throw new Error("Application E2E fixture ports are invalid");
}

export async function runRoleSuites(
  locales,
  roles,
  basePort,
  run,
  isolatedFixtures = true,
  workerCount = 1,
) {
  validateRoleSuites(locales, roles, basePort, isolatedFixtures, workerCount);
  const errors = [];
  let nextLocale = 0;
  const localeWorker = async () => {
    while (nextLocale < locales.length) {
      const localeIndex = nextLocale++;
      const locale = locales[localeIndex];
      let next = 0;
      const worker = async () => {
        while (next < roles.length) {
          const roleIndex = next++;
          const role = roles[roleIndex];
          await Promise.all(
            Array.from({ length: workerCount }, async (_, workerIndex) => {
              const port = roleWorkerPort(
                locales,
                roles,
                basePort,
                localeIndex,
                roleIndex,
                workerIndex,
                workerCount,
                isolatedFixtures,
              );
              try {
                await run(locale, role, port, workerIndex, workerCount);
              } catch (error) {
                errors.push(error);
              }
            }),
          );
        }
      };
      // Real platform sessions retain the original serial execution. Fixture roles
      // may use two process-isolated workers when the caller opts in.
      await Promise.all(
        Array.from(
          { length: Math.min(isolatedFixtures ? 2 : 1, roles.length) },
          worker,
        ),
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(isolatedFixtures ? 2 : 1, locales.length) },
      localeWorker,
    ),
  );
  if (errors.length)
    throw new AggregateError(errors, "Application E2E role launches failed");
}
