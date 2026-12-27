import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { Pool } from "pg";
import type { MeteringServicePrincipal } from "./metering-auth.service.js";

export type MeteringObservation = {
  eventId: string;
  meter: string;
  quantity: string;
  periodStart: string;
  periodEnd: string;
  resourceId?: string;
};

@Injectable()
export class MeteringRepository implements OnModuleDestroy {
  private readonly pool?: Pool;

  constructor() {
    const connectionString = process.env.METERING_INGEST_DATABASE_URL;
    if (!connectionString) return;
    this.pool = new Pool({
      connectionString,
      options: "-c role=wasalx_metering_ingest_client",
      max: boundedInteger(process.env.METERING_DATABASE_POOL_SIZE, 4, 1, 10),
      statement_timeout: 15_000,
      application_name: "wasalx-metering-ingest",
    });
  }

  isConfigured() {
    return Boolean(this.pool);
  }

  async ingest(
    principal: MeteringServicePrincipal,
    observations: MeteringObservation[],
  ) {
    const client = await this.requiredPool().connect();
    try {
      await client.query("BEGIN");
      const response = await client.query<{ result: unknown }>(
        `WITH RECURSIVE observations AS (
           SELECT input.position,input.event_id,input.meter,input.quantity,
                  input.period_start,input.period_end,input.resource_id
             FROM unnest($4::text[],$5::text[],$6::numeric[],$7::timestamptz[],$8::timestamptz[],$9::text[])
                  WITH ORDINALITY AS input(event_id,meter,quantity,period_start,period_end,resource_id,position)
         ), processed AS (
           SELECT observation.position,
                  app.ingest_usage_meter_event($1,$2,$3,observation.event_id,observation.meter,
                    observation.quantity,observation.period_start,observation.period_end,observation.resource_id) AS result
             FROM observations observation
            WHERE observation.position=1
           UNION ALL
           SELECT next_observation.position,
                  app.ingest_usage_meter_event($1,$2,$3,next_observation.event_id,next_observation.meter,
                    next_observation.quantity,next_observation.period_start,next_observation.period_end,next_observation.resource_id) AS result
             FROM processed previous
             JOIN observations next_observation ON next_observation.position=previous.position+1
         )
         SELECT result FROM processed ORDER BY position`,
        [
          principal.tenantId,
          principal.source,
          principal.subject,
          observations.map((observation) => observation.eventId),
          observations.map((observation) => observation.meter),
          observations.map((observation) => observation.quantity),
          observations.map((observation) => observation.periodStart),
          observations.map((observation) => observation.periodEnd),
          observations.map((observation) => observation.resourceId ?? null),
        ],
      );
      const results: Array<Record<string, unknown>> = [];
      for (const row of response.rows) {
        const value = row.result;
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          throw new Error("Metering ingestion returned no result");
        }
        results.push(value as Record<string, unknown>);
      }
      await client.query("COMMIT");
      return results;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async captureNextPeriod() {
    const result = await this.requiredPool().query<{ result: unknown }>(
      "SELECT app.capture_next_usage_metering_period() AS result",
    );
    const value = result.rows[0]?.result;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Metering capture returned no result");
    }
    return value as Record<string, unknown>;
  }

  /** Renews due subscriptions, issues their invoices and marks overdue ones. */
  async advanceBilling() {
    const result = await this.requiredPool().query<{ changed: number }>(
      "SELECT app.advance_billing_periods() AS changed",
    );
    return Number(result.rows[0]?.changed ?? 0);
  }

  async onModuleDestroy() {
    await this.pool?.end();
  }

  private requiredPool() {
    if (!this.pool) {
      throw new Error(
        "METERING_INGEST_DATABASE_URL for the execution-only metering role is required",
      );
    }
    return this.pool;
  }
}

function boundedInteger(
  raw: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
) {
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(
      `Metering database pool size must be between ${minimum} and ${maximum}`,
    );
  }
  return value;
}
