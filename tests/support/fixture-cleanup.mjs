export async function runWithFixtureCleanup(run, cleanup) {
  let result;
  try {
    result = await run();
  } catch (primaryError) {
    try {
      await cleanup();
    } catch {
      try {
        primaryError.cleanupFailed = true;
      } catch {
        // A frozen error or a thrown primitive may not accept the cleanup marker.
      }
    }
    throw primaryError;
  }

  await cleanup();
  return result;
}
