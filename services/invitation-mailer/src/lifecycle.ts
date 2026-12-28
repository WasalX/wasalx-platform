/**
 * Runs `drain` until stopped. A drain that reports a backlog is followed by the next one at
 * once; an idle or failed drain waits for the poll interval.
 */
export function startPollLoop({
  drain,
  pollIntervalMs,
  onError,
  setTimer = (run, delay) => setTimeout(run, delay),
}: {
  drain: () => Promise<{ backlog: boolean }>;
  pollIntervalMs: number;
  onError: (error: unknown) => void;
  setTimer?: (run: () => void, delay: number) => NodeJS.Timeout;
}) {
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();

  const tick = async () => {
    let delay = pollIntervalMs;
    try {
      if ((await drain()).backlog) delay = 0;
    } catch (error) {
      onError(error);
    }
    schedule(delay);
  };
  const schedule = (delay: number) => {
    if (stopping) return;
    timer = setTimer(() => {
      if (!stopping) inFlight = tick();
    }, delay);
    timer.unref();
  };
  schedule(0);

  return {
    /** Schedules no further drain and resolves once the current one has finished. */
    async stop() {
      stopping = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}

/** Waits for current work, then closes SMTP pools, cached secrets and the database in that order. */
export async function shutdownMailer({
  loop,
  closeServer,
  provider,
  secrets,
  store,
}: {
  loop: { stop(): Promise<void> };
  closeServer: () => Promise<void>;
  provider: { close(): void };
  secrets: { close(): void };
  store: { close(): Promise<void> };
}) {
  await Promise.all([loop.stop(), closeServer()]);
  try {
    provider.close();
  } finally {
    secrets.close();
    await store.close();
  }
}
