const providerErrorClasses = new Set([
  "dns",
  "timeout",
  "connection_refused",
  "tls",
  "tls_ca_unavailable",
  "auth_refused",
  "protocol",
  "secret_unavailable",
  "unknown",
]);

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  process.stderr.write("Invitation mailer readiness port is invalid\n");
  process.exitCode = 1;
} else {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/readyz`, {
      redirect: "error",
    });
    if (!response.ok) {
      const readiness = await response.json().catch(() => null);
      const failed = [
        "database",
        "secretSidecar",
        "deliverySecrets",
        "providerConnection",
        "polling",
      ].filter((stage) => readiness?.[stage] === false);
      const errorClass = readiness?.providerConnectionError;
      const detail =
        readiness?.providerConnection === false &&
        providerErrorClasses.has(errorClass)
          ? `, provider error: ${errorClass}`
          : "";
      process.stderr.write(
        `Invitation mailer readiness HTTP ${response.status}, failed stages: ${failed.join(", ") || "unknown"}${detail}\n`,
      );
      process.exitCode = 1;
    }
  } catch {
    process.stderr.write("Invitation mailer readiness request failed\n");
    process.exitCode = 1;
  }
}
