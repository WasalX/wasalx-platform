import { ForbiddenException, Injectable } from "@nestjs/common";
import { DatabaseService } from "./database.service.js";
import type { Principal } from "./types.js";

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
    return requirePolicy(policyKey, row);
  }

  async resolveForMember(
    member: PolicyMember,
    policyKey: string,
  ): Promise<ResolvedPolicy> {
    const { sql, values } = memberPolicyQuery(member, policyKey);
    const [row] = await this.database.rows<ResolvedPolicy>(
      member.tenantId,
      sql,
      values,
    );
    if (!row)
      throw new ForbiddenException("An active tenant membership is required");
    return requirePolicy(policyKey, row);
  }
}

type PolicyMember = Pick<Principal, "tenantId" | "userId" | "subject">;

/** Also used as a subquery so the policy and its consumer share a snapshot.
 * Workspace-wide actions have no selected team or mailbox. */
export function memberPolicyQuery(member: PolicyMember, policyKey: string) {
  return {
    sql: `SELECT policy.value, policy.source_scope_type, policy.source_scope_id, policy.version
         FROM tenant_memberships membership
         JOIN users person ON person.id = membership.user_id
         CROSS JOIN LATERAL app.resolve_policy_configuration(
           $1, app.current_policy_plan_id(), membership.tenant_id, NULL, NULL, membership.user_id
         ) policy
        WHERE membership.tenant_id = $2 AND membership.user_id = $3
          AND membership.state = 'ACTIVE' AND person.oidc_subject = $4`,
    values: [policyKey, member.tenantId, member.userId, member.subject],
  };
}

function requirePolicy(
  policyKey: string,
  row?: ResolvedPolicy,
): ResolvedPolicy {
  if (!row || !row.value || typeof row.value !== "object")
    throw new Error(`Resolved policy ${policyKey} is unavailable`);
  return row;
}
