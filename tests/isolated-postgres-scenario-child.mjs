const {
  modulePath,
  exportName,
  options,
  args = [],
} = JSON.parse(process.env.WASALX_ISOLATED_SCENARIO);
const scenario = await import(modulePath);
if (typeof scenario[exportName] !== "function")
  throw new Error(`Unknown isolated PostgreSQL scenario export: ${exportName}`);
const startedAt = performance.now();
const result = await scenario[exportName](options, ...args);
process.stderr.write(
  JSON.stringify({
    kind: "isolated-postgres-scenario-timing",
    scenario: exportName,
    durationMs: Math.round(performance.now() - startedAt),
  }) + "\n",
);
process.stdout.write(JSON.stringify(result) + "\n");
