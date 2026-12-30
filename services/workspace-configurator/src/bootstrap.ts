import { shutdownNodeObservability, startNodeObservability } from "@wasalx/observability/node";
import { loadConfiguratorConfig } from "./config.js";
import { runConfigurator } from "./runtime.js";
import { safeError } from "./safe-output.js";

startNodeObservability({ serviceName: process.env.OTEL_SERVICE_NAME ?? "wasalx-workspace-configurator" });

try {
  const result = await runConfigurator(loadConfiguratorConfig());
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  process.stderr.write(`${JSON.stringify(safeError(error))}\n`);
  process.exitCode = 1;
} finally {
  await shutdownNodeObservability();
}
