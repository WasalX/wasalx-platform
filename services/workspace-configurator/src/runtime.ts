import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ConfiguratorConfig } from "./config.js";
import { createVerifiedBackup } from "./backup-runtime.js";
import { assertSecretFree } from "./safe-output.js";
import { ZammadAdminClient } from "./zammad-client.js";
import { observeDuration, recordMetric, recordStructuredLog, safeErrorCode, withSpan } from "@wasalx/observability";

export async function runConfigurator(config: ConfiguratorConfig, request: typeof fetch = fetch) {
  const startedAt = Date.now();
  return withSpan("workspace_configurator.run", {
    attributes: { "wasalx.component": "workspace_configurator", "wasalx.operation": config.action },
  }, async () => {
    let result: Record<string, unknown>;
    let outcome = "failed";
    try {
      if (config.action === "backup" || config.action === "control-backup") {
        result = await createVerifiedBackup(config);
      } else {
        const client = new ZammadAdminClient(config.zammadBaseUrl, config.zammadToken, config.requestTimeoutMs, request);
        if (config.action === "package") result = await client.configurePackage(config);
        else if (config.action === "oidc") result = await client.configureOidc(config);
        else result = await client.configureDefaults(config);
        recordMetric("wasalx_provisioning_operations_total", 1, { component: "workspace_configurator", operation: config.action, result: "succeeded" });
        observeDuration("wasalx_provisioning_duration_seconds", startedAt, { component: "workspace_configurator", operation: config.action, result: "succeeded" });
      }
      assertSecretFree(result);
      if (config.action !== "backup" && config.action !== "control-backup") await writeConfigurationReceipt(config.outputDirectory, config.action, result);
      outcome = "succeeded";
      return result;
    } catch (error) {
      recordStructuredLog("error", "workspace_configurator.failed", { operation: config.action, error_code: safeErrorCode(error) });
      throw error;
    } finally {
      if (outcome === "failed") {
        const metric = config.action === "backup" || config.action === "control-backup" ? "wasalx_backup_duration_seconds" : "wasalx_provisioning_duration_seconds";
        observeDuration(metric, startedAt, { component: "workspace_configurator", operation: config.action, result: "failed" });
      }
    }
  });
}

async function writeConfigurationReceipt(outputDirectory: string, action: string, result: Record<string, unknown>) {
  await mkdir(outputDirectory, { recursive: true, mode: 0o700 });
  await chmod(outputDirectory, 0o700);
  const destination = path.join(outputDirectory, `${action}.receipt.json`);
  const temporary = `${destination}.${process.pid}.partial`;
  await writeFile(temporary, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  await chmod(temporary, 0o600);
  await rename(temporary, destination);
}
