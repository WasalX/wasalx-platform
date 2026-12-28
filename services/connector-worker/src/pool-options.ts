export const connectorWorkerPoolOptions = {
  // The durable scheduler scans every 15 seconds. Keep idle backends warm
  // across scans while bounding connection acquisition during saturation.
  idleTimeoutMillis: 60_000,
  connectionTimeoutMillis: 15_000,
} as const;
