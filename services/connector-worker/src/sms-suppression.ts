import type { PoolClient } from "pg";

export type VerifiedSmsOptOut = {
  tenantId: string;
  connectionId: string;
  recipient: string;
  verifiedOptOut: true;
  observedAt: Date;
  requestId: string;
};

/** Record a verified STOP in the same tenant transaction as inbound handling. */
export async function recordSmsOptOut(
  client: PoolClient,
  input: VerifiedSmsOptOut,
): Promise<void> {
  if (
    client.getTransactionStatus() !== "T" ||
    input.verifiedOptOut !== true ||
    typeof input.recipient !== "string" ||
    !(input.observedAt instanceof Date) ||
    !Number.isFinite(input.observedAt.getTime())
  )
    throw new Error("Invalid SMS opt-out context");

  await client.query("SELECT app.record_sms_opt_out($1,$2,$3,$4,$5,$6)", [
    input.tenantId,
    input.connectionId,
    input.recipient,
    input.verifiedOptOut,
    input.observedAt,
    input.requestId,
  ]);
}

/**
 * Check every attempt, including retries, automation and replies. Dispatch only
 * on explicit true and before committing the same READ COMMITTED transaction.
 * A database error aborts the attempt and must propagate to the caller.
 */
export async function smsSendingAllowed(
  client: PoolClient,
  tenantId: string,
  recipient: string,
): Promise<boolean> {
  if (
    client.getTransactionStatus() !== "T" ||
    typeof tenantId !== "string" ||
    typeof recipient !== "string"
  )
    return false;

  const result = await client.query<{ allowed: boolean }>(
    "SELECT app.sms_sending_allowed($1,$2) AS allowed",
    [tenantId, recipient],
  );
  return result.rows.length === 1 && result.rows[0].allowed === true;
}
