export function storageRemovalReady(
  environment: NodeJS.ProcessEnv = process.env,
) {
  return (
    environment.WORKSPACE_STORAGE_REMOVAL_ENABLED === "true" &&
    environment.WORKSPACE_STORAGE_REMOVAL_PRODUCTION_READY === "true"
  );
}
