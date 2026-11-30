import { expect } from "@playwright/test";

// Probe externally observable readiness when the service has no ready event.
export async function pollFor(read, message, timeout, interval) {
  let result;
  const probe = async () => {
    result = await read();
    return Boolean(result);
  };
  const options = { message, timeout, intervals: [interval] };
  await expect.poll(probe, options).toBe(true);
  return result;
}
