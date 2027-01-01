import { createHash, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { parseProviderRequest, ProviderError, type ProviderRequest, type ProviderResponse } from "./types.js";

export type Claim = { kind: "CLAIMED"; token: string } | { kind: "REPLAY"; response: ProviderResponse };
export type RollbackTask = { input: ProviderRequest; claimToken: string };

type Operation = Pick<ProviderRequest, "tenant_id" | "operation_id" | "idempotency_key" | "fencing_token">;
type Candidate = Omit<Operation, "fencing_token"> & {
  fencing_token: string;
  action: string;
  request_json: unknown;
  claim_token: string | null;
  state: string;
};

export interface ProviderStore {
  claim(input: ProviderRequest): Promise<Claim>;
  complete(input: ProviderRequest, claimToken: string, response: ProviderResponse): Promise<void>;
  release(input: ProviderRequest, claimToken: string, code: string): Promise<void>;
  fail(input: ProviderRequest, claimToken: string, code: string, rollbackPending: boolean): Promise<void>;
  claimRollbackPending(limit: number): Promise<RollbackTask[]>;
  failRollback(input: ProviderRequest, claimToken: string, code: string): Promise<void>;
  rollbackIfAuthoritative(
    input: ProviderRequest,
    claimToken: string,
    rollback: () => Promise<void>,
  ): Promise<boolean>;
  ready(): Promise<boolean>;
  close(): Promise<void>;
}

export class PostgresProviderStore implements ProviderStore {
  private readonly pool: Pool;
  constructor(connectionString: string, private readonly leaseSeconds = 30) {
    this.pool = new Pool({ connectionString, max: 10, statement_timeout: 15_000, application_name: "wasalx-workspace-provider" });
  }

  private async withTenant<T>(tenantId: string, run: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
      const value = await run(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally { client.release(); }
  }

  async claim(input: ProviderRequest): Promise<Claim> {
    parseProviderRequest(input, input.tenant_id, input.action);
    return this.withTenant<Claim>(input.tenant_id, async client => {
      await client.query("INSERT INTO workspace_provider.tenants (tenant_id, highest_fencing_token) VALUES ($1,$2) ON CONFLICT DO NOTHING", [input.tenant_id, input.fencing_token]);
      const tenant = await client.query<{ highest_fencing_token: string }>("SELECT highest_fencing_token FROM workspace_provider.tenants WHERE tenant_id=$1 FOR UPDATE", [input.tenant_id]);
      const highest = Number(tenant.rows[0]?.highest_fencing_token);
      if (input.fencing_token < highest) throw new ProviderError(409, "STALE_FENCING_TOKEN", "A newer provider operation already exists.");
      if (input.fencing_token > highest) {
        await client.query("UPDATE workspace_provider.tenants SET highest_fencing_token=$2, updated_at=clock_timestamp() WHERE tenant_id=$1", [input.tenant_id, input.fencing_token]);
        await client.query("UPDATE workspace_provider.operations SET state='SUPERSEDED', claim_token=NULL, claim_expires_at=NULL, updated_at=clock_timestamp() WHERE tenant_id=$1 AND fencing_token<$2 AND state IN ('PENDING','ROLLBACK_PENDING')", [input.tenant_id, input.fencing_token]);
      }
      const requestSha = sha256(JSON.stringify(input));
      const existing = await client.query<{ request_sha256: string; action: string; fencing_token: string; state: string; response_json: ProviderResponse | null; leased: boolean }>(
        "SELECT request_sha256, action, fencing_token, state, response_json, claim_expires_at>clock_timestamp() AS leased FROM workspace_provider.operations WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE",
        [input.tenant_id, input.idempotency_key],
      );
      const row = existing.rows[0];
      if (row && (row.request_sha256 !== requestSha || row.action !== input.action || Number(row.fencing_token) !== input.fencing_token)) {
        throw new ProviderError(409, "IDEMPOTENCY_CONFLICT", "The idempotency key was already used for a different request.");
      }
      if (row?.state === "READY" && row.response_json) {
        await this.appendAudit(client, input, "REPLAYED", { state: "READY" });
        return { kind: "REPLAY", response: row.response_json };
      }
      if (row?.leased || row?.state === "ROLLBACK_PENDING") {
        throw new ProviderError(503, "OPERATION_IN_PROGRESS", "The provider operation is already in progress.", true);
      }
      if (row && row.state !== "PENDING") {
        throw new ProviderError(409, "OPERATION_TERMINAL", "The provider operation has ended.");
      }
      const claimToken = randomUUID();
      await client.query(
        `INSERT INTO workspace_provider.operations (tenant_id,idempotency_key,operation_id,action,fencing_token,request_sha256,request_json,state,claim_token,claim_expires_at,attempts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'PENDING',$8,clock_timestamp()+($9 || ' seconds')::interval,1)
         ON CONFLICT (tenant_id,idempotency_key) DO UPDATE SET state='PENDING', claim_token=EXCLUDED.claim_token, claim_expires_at=EXCLUDED.claim_expires_at, attempts=workspace_provider.operations.attempts+1, updated_at=clock_timestamp()`,
        [input.tenant_id, input.idempotency_key, input.operation_id, input.action, input.fencing_token, requestSha, input, claimToken, this.leaseSeconds],
      );
      await this.appendAudit(client, input, row ? "RETRY_CLAIMED" : "CLAIMED", { action: input.action });
      return { kind: "CLAIMED", token: claimToken };
    });
  }

  async complete(input: ProviderRequest, claimToken: string, response: ProviderResponse) {
    if (response.tenant_id !== input.tenant_id || response.idempotency_key !== input.idempotency_key ||
        response.fencing_token !== input.fencing_token || response.action !== input.action) throw claimLost();
    await this.transition(input, claimToken, "READY", "READY", response);
  }
  async release(input: ProviderRequest, claimToken: string, code: string) {
    await this.transition(input, claimToken, "PENDING", code);
  }
  async fail(input: ProviderRequest, claimToken: string, code: string, rollbackPending: boolean) {
    await this.transition(input, claimToken, rollbackPending ? "ROLLBACK_PENDING" : "FAILED", code);
  }
  async claimRollbackPending(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) throw new Error("Invalid rollback claim limit");
    const due = await this.pool.query<{ tenant_id: string }>(
      "SELECT tenant_id FROM workspace_provider.due_rollback_tenants($1)", [limit],
    );
    const slots = new Map<string, number>();
    for (const { tenant_id } of due.rows) slots.set(tenant_id, (slots.get(tenant_id) ?? 0) + 1);

    const tasks: RollbackTask[] = [];
    for (const [tenantId, count] of slots) {
      await this.withTenant(tenantId, async client => {
        // Use the same tenant-first lock order as a newer claim and audit writes.
        const tenant = await client.query(
          "SELECT highest_fencing_token FROM workspace_provider.tenants WHERE tenant_id=$1 FOR UPDATE SKIP LOCKED",
          [tenantId],
        );
        if (tenant.rowCount !== 1) return;
        const { rows } = await client.query<Candidate>(
          `WITH candidates AS (
            SELECT tenant_id,idempotency_key,rollback_attempts>=rollback_max_attempts AS exhausted
            FROM workspace_provider.operations
            WHERE tenant_id=$1 AND state='ROLLBACK_PENDING'
              AND (claim_expires_at IS NULL OR claim_expires_at<=statement_timestamp())
            ORDER BY updated_at,idempotency_key LIMIT $2 FOR UPDATE SKIP LOCKED
          )
          UPDATE workspace_provider.operations op SET
            state=CASE WHEN c.exhausted THEN 'FAILED' ELSE op.state END,
            error_code=CASE WHEN c.exhausted THEN 'ROLLBACK_LEASE_EXPIRED' ELSE op.error_code END,
            claim_token=CASE WHEN NOT c.exhausted THEN gen_random_uuid() END,
            claim_expires_at=CASE WHEN NOT c.exhausted THEN clock_timestamp()+make_interval(secs=>$3) END,
            rollback_attempts=op.rollback_attempts+CASE WHEN c.exhausted THEN 0 ELSE 1 END,
            updated_at=clock_timestamp()
          FROM candidates c WHERE op.tenant_id=c.tenant_id AND op.idempotency_key=c.idempotency_key
          RETURNING op.tenant_id,op.operation_id,op.idempotency_key,op.action,op.fencing_token,
                    op.request_json,op.claim_token,op.state`,
          [tenantId, count, this.leaseSeconds],
        );
        for (const row of rows) {
          const identity = { ...row, fencing_token: Number(row.fencing_token) };
          if (row.state === "FAILED") {
            await this.appendAudit(client, identity, "REPLAY_ROLLBACK_FAILED", { state: row.state, code: "ROLLBACK_LEASE_EXPIRED" });
            continue;
          }
          const input = rollbackInput(row);
          if (!input || row.fencing_token !== tenant.rows[0].highest_fencing_token) {
            const state = input ? "SUPERSEDED" : "FAILED";
            const code = input ? "STALE_FENCING_TOKEN" : "REQUEST_INVALID";
            const rejected = await client.query(
              `UPDATE workspace_provider.operations SET state=$4,error_code=$5,claim_token=NULL,claim_expires_at=NULL
               WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_token=$3`,
              [tenantId, row.idempotency_key, row.claim_token, state, code],
            );
            if (rejected.rowCount !== 1) throw claimLost();
            await this.appendAudit(client, identity, "REPLAY_ROLLBACK_FAILED", { state, code });
            continue;
          }
          if (!row.claim_token) throw claimLost();
          tasks.push({ input, claimToken: row.claim_token });
        }
      });
    }
    return tasks;
  }

  async failRollback(input: ProviderRequest, claimToken: string, code: string) {
    await this.withTenant(input.tenant_id, async client => {
      if (!await this.lockClaim(client, input, claimToken, "ROLLBACK_PENDING")) throw claimLost();
      const updated = await client.query(
        `UPDATE workspace_provider.operations SET state=CASE WHEN rollback_attempts>=rollback_max_attempts THEN 'FAILED' ELSE 'ROLLBACK_PENDING' END,
          error_code=$4,claim_token=NULL,claim_expires_at=NULL,updated_at=clock_timestamp()
         WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_token=$3 RETURNING state`,
        [input.tenant_id, input.idempotency_key, claimToken, code],
      );
      if (updated.rowCount !== 1) throw claimLost();
      await this.appendAudit(client, input, "REPLAY_ROLLBACK_FAILED", { state: updated.rows[0].state, code });
    });
  }

  private async lockClaim(client: PoolClient, input: ProviderRequest, token: string, state: "PENDING" | "ROLLBACK_PENDING") {
    const tenant = await client.query(
      "SELECT highest_fencing_token FROM workspace_provider.tenants WHERE tenant_id=$1 FOR UPDATE",
      [input.tenant_id],
    );
    if (Number(tenant.rows[0]?.highest_fencing_token) !== input.fencing_token) return false;
    // PostgreSQL can evaluate WHERE before locking and need not recheck it
    // after an unchanged row is unlocked. Check the lease on the locked row.
    const operation = await client.query(
      `WITH locked AS MATERIALIZED (
         SELECT claim_expires_at FROM workspace_provider.operations
         WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_token=$3 AND state=$4
           AND operation_id=$5 AND action=$6 AND fencing_token=$7 AND request_json=$8::jsonb
         FOR UPDATE SKIP LOCKED
       )
       SELECT 1 FROM locked WHERE claim_expires_at>clock_timestamp()`,
      [input.tenant_id, input.idempotency_key, token, state, input.operation_id, input.action, input.fencing_token, input],
    );
    return operation.rowCount === 1;
  }

  async rollbackIfAuthoritative(input: ProviderRequest, claimToken: string, rollback: () => Promise<void>) {
    return this.withTenant(input.tenant_id, async client => {
      if (!await this.lockClaim(client, input, claimToken, "ROLLBACK_PENDING")) return false;
      parseProviderRequest(input, input.tenant_id, input.action);
      // Hold both locks through the destructive call and commit, even if the
      // lease expires during the call. A newer fence cannot overtake it.
      await rollback();
      const updated = await client.query(
        "UPDATE workspace_provider.operations SET state='ROLLED_BACK', claim_token=NULL, claim_expires_at=NULL, updated_at=clock_timestamp() WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_token=$3",
        [input.tenant_id, input.idempotency_key, claimToken],
      );
      if (updated.rowCount !== 1) throw claimLost();
      await this.appendAudit(client, input, "ROLLED_BACK", { state: "ROLLED_BACK" });
      return true;
    });
  }
  async ready() {
    try {
      const result = await this.pool.query(`SELECT
        COALESCE(has_function_privilege(to_regprocedure('workspace_provider.due_rollback_tenants(integer)'),'EXECUTE'),false)
        AND COALESCE(has_table_privilege(to_regclass('workspace_provider.operations'),'SELECT'),false) AS ok`);
      return result.rows[0]?.ok === true;
    } catch { return false; }
  }
  async close() { await this.pool.end(); }

  private async transition(input: ProviderRequest, claimToken: string, state: string, event: string, response?: ProviderResponse) {
    await this.withTenant(input.tenant_id, async client => {
      if (!await this.lockClaim(client, input, claimToken, "PENDING")) throw claimLost();
      const updated = await client.query(
        `UPDATE workspace_provider.operations
            SET state=$4,response_json=$5,
                error_code=CASE WHEN $4='READY' THEN NULL ELSE $6 END,
                claim_token=CASE WHEN $4='ROLLBACK_PENDING' THEN claim_token ELSE NULL END,
                claim_expires_at=CASE WHEN $4='ROLLBACK_PENDING' THEN claim_expires_at ELSE NULL END,
                updated_at=clock_timestamp()
          WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_token=$3`,
        [input.tenant_id, input.idempotency_key, claimToken, state, response ?? null, event],
      );
      if (updated.rowCount !== 1) throw claimLost();
      await this.appendAudit(client, input, event, { state });
    });
  }

  private async appendAudit(client: PoolClient, input: Operation, eventType: string, details: Record<string, unknown>) {
    const prior = await client.query<{ event_sha256: string }>("SELECT event_sha256 FROM workspace_provider.audit_events WHERE tenant_id=$1 ORDER BY event_id DESC LIMIT 1", [input.tenant_id]);
    const previous = prior.rows[0]?.event_sha256 ?? null;
    const safe = { ...details, idempotency_key_sha256: sha256(input.idempotency_key) };
    const hash = sha256(JSON.stringify([previous, input.tenant_id, input.operation_id, eventType, input.fencing_token, safe]));
    await client.query("INSERT INTO workspace_provider.audit_events (tenant_id,operation_id,event_type,fencing_token,previous_event_sha256,event_sha256,safe_details) VALUES ($1,$2,$3,$4,$5,$6,$7)", [input.tenant_id, input.operation_id, eventType, input.fencing_token, previous, hash, safe]);
  }
}

function sha256(value: string) { return createHash("sha256").update(value).digest("hex"); }

function claimLost() {
  return new ProviderError(409, "CLAIM_LOST", "The provider operation lease was lost.");
}

function rollbackInput(row: Candidate) {
  try {
    const input = parseProviderRequest(row.request_json, row.tenant_id, row.action);
    return input.operation_id === row.operation_id && input.idempotency_key === row.idempotency_key &&
      input.fencing_token === Number(row.fencing_token) ? input : null;
  } catch (error) {
    if (error instanceof ProviderError && error.code === "REQUEST_INVALID") return null;
    throw error;
  }
}
