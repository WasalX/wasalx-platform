import { startNodeObservability } from "@wasalx/observability/node";

startNodeObservability({ serviceName: process.env.OTEL_SERVICE_NAME ?? "wasalx-workspace-provider" });
await import("./main.js");
export {};
