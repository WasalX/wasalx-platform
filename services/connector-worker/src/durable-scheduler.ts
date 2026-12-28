import { createHash } from "node:crypto";
import { signServiceJwt } from "../../../packages/core/src/service-auth.js";
import type { DrainJob } from "./types.js";
import { currentTraceCarrier } from "@wasalx/observability";
import { settleAll } from "./settle.js";

export type DurableWorkType = "delivery" | "inbound" | "connection" | "privacy" | "routing" | "webhook";
export type DueTenantWork = { tenantId: string; workType: DurableWorkType; metaTransitionEventIds?: string[] };

export interface DurableSchedulerStore {
  dueWork(limit?: number): Promise<DueTenantWork[]>;
}

type DurableJobOptions = {
  jobId: string;
  removeOnComplete: boolean;
  removeOnFail: boolean;
  attempts: number;
  backoff: { type: "exponential"; delay: number };
};

export interface DurableSchedulerQueue {
  add(name: string, data: DrainJob, options: DurableJobOptions): Promise<unknown>;
  /** One pipelined write for the whole batch; queues without it get one `add` per job. */
  addBulk?(jobs: Array<{ name: string; data: DrainJob; opts: DurableJobOptions }>): Promise<unknown>;
}

type DurableSchedulerOptions = {
  intervalMs?: number;
  scanLimit?: number;
  /** Delay before the next scan when the last one filled `scanLimit`. */
  saturatedIntervalMs?: number;
  /** Largest share of the idle interval added at random, from 0 to 0.15. */
  jitterRatio?: number;
  /** Returns a number in [0, 1), like Math.random. */
  random?: () => number;
  onError?: (error: Error) => void;
};

const jobScopes: Record<DurableWorkType, string> = {
  delivery: "delivery:drain",
  inbound: "inbox:drain",
  connection: "connection:drain",
  privacy: "privacy:drain",
  routing: "routing:drain",
  webhook: "webhook:drain",
};

/**
 * Polls the database's narrow SECURITY DEFINER discovery function and wakes the
 * matching BullMQ tenant queues. The database remains authoritative: duplicate
 * wakeups are harmless because each processor uses row leases and fencing.
 */
export class DurableWorkScheduler {
  private readonly intervalMs: number;
  private readonly scanLimit: number;
  private readonly saturatedIntervalMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private running = false;
  private saturated = false;
  private lastSuccessAt = 0;

  constructor(
    private readonly store: DurableSchedulerStore,
    private readonly queues: Record<DurableWorkType, DurableSchedulerQueue>,
    private readonly jwtSecret: string,
    private readonly options: DurableSchedulerOptions = {},
  ) {
    if (jwtSecret.length < 32) throw new Error("WORKER_JOB_JWT_SECRET must contain at least 32 characters");
    this.intervalMs = boundedInteger(options.intervalMs ?? 15_000, 1_000, 60_000, "scheduler interval");
    this.scanLimit = boundedInteger(options.scanLimit ?? 200, 1, 1_000, "scheduler scan limit");
    this.saturatedIntervalMs = boundedInteger(options.saturatedIntervalMs ?? 1_000, 100, 60_000, "scheduler saturated interval");
    this.jitterRatio = options.jitterRatio ?? 0.15;
    if (!(this.jitterRatio >= 0 && this.jitterRatio <= 0.15)) throw new Error("scheduler jitter ratio must be between 0 and 0.15");
    this.random = options.random ?? Math.random;
  }

  start() {
    if (this.started) return;
    this.started = true;
    void this.run();
  }

  stop() {
    this.started = false;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private async run() {
    try {
      await this.tick();
    } finally {
      if (this.started) {
        // Replacing any pending timer keeps one loop even across stop/start.
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.run(), this.nextDelayMs());
        this.timer.unref?.();
      }
    }
  }

  private nextDelayMs() {
    // A full page means more work was probably left behind.
    if (this.saturated) return Math.min(this.saturatedIntervalMs, this.intervalMs);
    // Jitter keeps replicas that started together from scanning together.
    return this.intervalMs + Math.floor(this.intervalMs * this.jitterRatio * this.random());
  }

  async tick() {
    if (this.running) return { skipped: true, queued: 0 };
    this.running = true;
    this.saturated = false;
    try {
      const work = await this.store.dueWork(this.scanLimit);
      // A rejected Redis write must not release the overlap guard while other
      // writes from this scan are still running.
      const byType = new Map<DurableWorkType, DueTenantWork[]>();
      for (const item of work) {
        const items = byType.get(item.workType);
        if (items) items.push(item);
        else byType.set(item.workType, [item]);
      }
      await settleAll([...byType].map(([workType, items]) => this.enqueue(workType, items)));
      this.lastSuccessAt = Date.now();
      this.saturated = work.length >= this.scanLimit;
      return { skipped: false, queued: work.length };
    } catch (error) {
      this.options.onError?.(asError(error));
      return { skipped: false, queued: 0, error: true };
    } finally {
      this.running = false;
    }
  }

  ready() {
    return this.lastSuccessAt > 0 && Date.now() - this.lastSuccessAt <= this.intervalMs * 3;
  }

  private async enqueue(workType: DurableWorkType, items: DueTenantWork[]) {
    const queue = this.queues[workType];
    const jobs = await Promise.all(items.map((item) => this.job(item)));
    if (queue.addBulk) await queue.addBulk(jobs);
    else await settleAll(jobs.map((job) => queue.add(job.name, job.data, job.opts)));
  }

  private async job(item: DueTenantWork) {
    const now = Math.floor(Date.now() / 1_000);
    const token = await signServiceJwt(
      {
        iss: "wasalx-control",
        aud: "wasalx-connector-worker",
        sub: "durable-work-scheduler",
        tenant_id: item.tenantId,
        instance_id: "connector-worker",
        scope: jobScopes[item.workType],
        iat: now,
        exp: now + 240,
        jti: crypto.randomUUID(),
      },
      this.jwtSecret,
    );
    return {
      name: "drain",
      data: { tenantId: item.tenantId, token, telemetry: currentTraceCarrier(), ...(item.metaTransitionEventIds?.length?{metaTransitionEventIds:item.metaTransitionEventIds}:{}) },
      opts: {
        jobId: jobId(item),
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 5,
        backoff: { type: "exponential" as const, delay: 1_000 },
      },
    };
  }
}

/**
 * BullMQ ignores an add whose job ID already exists, and the existing job keeps
 * its own data. Event IDs therefore belong in the job ID: otherwise an active
 * plain delivery wake would discard them. The same events still deduplicate.
 */
function jobId(item: DueTenantWork) {
  const base = `durable-${item.workType}-${item.tenantId}`;
  if (!item.metaTransitionEventIds?.length) return base;
  const events = [...new Set(item.metaTransitionEventIds)].sort().join(",");
  return `${base}-transitions-${createHash("sha256").update(events).digest("hex").slice(0, 32)}`;
}

function boundedInteger(value: number, minimum: number, maximum: number, label: string) {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function asError(error: unknown) {
  return error instanceof Error ? error : new Error("Unknown durable scheduler failure");
}
