import {
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from "@nestjs/common";
import { recordStructuredLog } from "@wasalx/observability";
import { createHmac } from "node:crypto";
import { clampConcurrency, runBounded } from "./bounded-concurrency.js";
import { DatabaseService } from "./database.service.js";
import { ZammadServiceSecretService } from "./zammad-service-secret.service.js";

const PATH = "/api/v1/wasalx/workspace/settings";
const TIMEOUT_MS = 8_000;
const FIRST_RETRY_SECONDS = 30;
const LAST_RETRY_SECONDS = 3_600;

type Target = {
  id: string;
  base_url: string;
  service_secret_reference: string;
  wanted: string;
};

/**
 * Keeps each help desk on its workspace's own time zone, which its reports, schedules and dates follow.
 * The request states the wanted value, so sending it again is safe after an unknown result.
 */
@Injectable()
export class HelpDeskTimeZoneService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  // Each tenant holds one pooled connection while its help desk answers.
  private readonly concurrency = clampConcurrency(
    process.env.HELP_DESK_TIME_ZONE_SYNC_CONCURRENCY,
    2,
    4,
  );

  constructor(
    private readonly database: DatabaseService,
    private readonly secrets: ZammadServiceSecretService,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => void this.drain(), 15_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  wake(tenantId: string) {
    void this.syncTenant(tenantId).catch(() => this.failed("wake"));
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      const tenants = await this.database
        .pendingHelpDeskTimeZoneTenants()
        .catch(() => {
          this.failed("discovery");
          return [];
        });
      await runBounded(
        tenants,
        this.concurrency,
        (tenantId) => this.syncTenant(tenantId),
        { key: (tenantId) => tenantId, onError: () => this.failed("tenant") },
      );
    } finally {
      this.running = false;
    }
  }

  async syncTenant(tenantId: string) {
    await this.database.withTenant(tenantId, async (client) => {
      const tenant = (
        await client.query<{ active: boolean }>(
          "SELECT app.lock_current_active_tenant_for_event_admission() AS active",
        )
      ).rows[0];
      if (tenant?.active !== true) return;
      await client.query(
        `INSERT INTO help_desk_time_zones(tenant_id,zammad_instance_id)
         SELECT tenant_id,id FROM zammad_instances WHERE tenant_id=$1 AND state='WORKING'
         ON CONFLICT (tenant_id) DO NOTHING`,
        [tenantId],
      );
      // The lock covers the request, so two saves reach the help desk in order.
      const applied = (
        await client.query<{
          zammad_instance_id: string;
          time_zone: string | null;
          attempts: number;
        }>(
          "SELECT zammad_instance_id,time_zone,attempts FROM help_desk_time_zones WHERE tenant_id=$1 FOR UPDATE",
          [tenantId],
        )
      ).rows[0];
      const target = (
        await client.query<Target>(
          `SELECT z.id,z.base_url,z.service_secret_reference,s.time_zone AS wanted
           FROM zammad_instances z JOIN tenant_settings s ON s.tenant_id=z.tenant_id
          WHERE z.tenant_id=$1 AND z.state='WORKING' AND s.time_zone IS NOT NULL`,
          [tenantId],
        )
      ).rows[0];
      if (
        !applied ||
        !target ||
        (applied.zammad_instance_id === target.id &&
          applied.time_zone === target.wanted)
      )
        return;
      try {
        await this.send(tenantId, target);
      } catch {
        this.failed("request");
        await client.query(
          `UPDATE help_desk_time_zones SET attempts=attempts+1,updated_at=now(),
             next_attempt_at=now()+make_interval(secs=>$2::int) WHERE tenant_id=$1`,
          [
            tenantId,
            Math.min(
              LAST_RETRY_SECONDS,
              FIRST_RETRY_SECONDS * 2 ** Math.min(applied.attempts, 10),
            ),
          ],
        );
        return;
      }
      await client.query(
        `UPDATE help_desk_time_zones SET zammad_instance_id=$2,time_zone=$3,attempts=0,next_attempt_at=now(),updated_at=now()
          WHERE tenant_id=$1`,
        [tenantId, target.id, target.wanted],
      );
    });
  }

  private async send(tenantId: string, instance: Target) {
    const credentials = await this.secrets.resolveCredentials(
      instance.service_secret_reference,
      { tenantId, instanceId: instance.id },
    );
    const target = new URL(PATH, instance.base_url);
    // The provisioned tenant instance owns its private service origin, including Compose HTTP.
    if (
      target.username ||
      target.password ||
      target.hash ||
      !["http:", "https:"].includes(target.protocol)
    )
      throw new Error("Help desk address is invalid");
    const body = JSON.stringify({
      tenant_id: tenantId,
      instance_id: instance.id,
      time_zone: instance.wanted,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", credentials.jwtSecret)
      .update(`${timestamp}\n${body}`)
      .digest("hex");
    const response = await fetch(target, {
      method: "POST",
      headers: {
        authorization: `Token token=${credentials.apiToken}`,
        "content-type": "application/json",
        "x-wasalx-timestamp": timestamp,
        "x-wasalx-signature": signature,
      },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await response.body?.cancel();
    // A help desk without this add-on version answers 404 and is asked again later.
    if (!response.ok) throw new Error("Help desk refused the time zone");
  }

  private failed(phase: string) {
    recordStructuredLog("error", "native_projection.failed", {
      projection: "time_zone",
      phase,
    });
  }
}
