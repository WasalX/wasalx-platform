import { Injectable } from "@nestjs/common";
import { DatabaseService } from "./database.service.js";

export type PolicyScopeIds = {
  planId?: string | null;
  teamId?: string | null;
  mailboxId?: string | null;
  userId?: string | null;
};

export type ResolvedPolicy = {
  value: Record<string, unknown>;
  source_scope_type: string | null;
  source_scope_id: string | null;
  version: number | string;
};

/** Shared read path for settings, SLA, routing and other row-driven policies. */
@Injectable()
export class PolicyResolverService {
  constructor(private readonly database: DatabaseService) {}

  async resolve(
    tenantId: string,
    policyKey: string,
    scopes: PolicyScopeIds = {},
  ): Promise<ResolvedPolicy> {
    const row = (
      await this.database.rows<ResolvedPolicy>(
        tenantId,
        `SELECT value,source_scope_type,source_scope_id,version
           FROM app.resolve_policy_configuration($1,$2,$3,$4,$5,$6)`,
        [
          policyKey,
          scopes.planId ?? null,
          tenantId,
          scopes.teamId ?? null,
          scopes.mailboxId ?? null,
          scopes.userId ?? null,
        ],
      )
    )[0];
    if (!row || !row.value || typeof row.value !== "object")
      throw new Error(`Resolved policy ${policyKey} is unavailable`);
    return row;
  }
}
