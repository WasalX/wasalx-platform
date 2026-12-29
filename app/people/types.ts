import type { NativeAccountObservation } from "../../lib/control-plane-data";
import type { Access } from "../teams/access.ts";
import type { TenantRole } from "../../lib/tenant-permissions.ts";

export type TeamMember = {
  id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: TenantRole;
  state: "ACTIVE" | "SUSPENDED";
  version: number;
  created_at: string;
  updated_at: string;
  is_current_user: boolean;
  whatsapp_numbers?: string[];
  nativeObservation?: NativeAccountObservation;
};

export type InvitedTeam = { team_id: string; access: Access[] };

export type TeamInvitation = {
  id: string;
  email: string;
  display_name: string | null;
  role: TenantRole;
  state: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED";
  expires_at: string;
  version: number;
  created_at: string;
  updated_at: string;
  /** The support teams the person joins. An older server does not send them. */
  teams?: InvitedTeam[];
  teams_result?: {
    state: "APPLIED" | "PARTIAL";
    requested_team_ids: string[];
    applied_team_ids: string[];
    missing_team_ids: string[];
  } | null;
  delivery_state: string | null;
  delivery_attempts?: number;
  delivery_error_code?: string | null;
  delivery_error?: string | null;
  delivery_updated_at?: string | null;
};

export type TeamData = {
  members: TeamMember[];
  invitations: TeamInvitation[];
  capabilities: {
    can_invite: boolean;
    /** Absent from an older server, which would ignore the teams. */
    can_invite_to_teams?: boolean;
    can_manage_members: boolean;
    can_manage_owners: boolean;
  };
};

export const invitationDeliveryUnknown = (invitation: TeamInvitation) =>
  invitation.delivery_state === "FAILED_TERMINAL" &&
  invitation.delivery_error_code === "INVITATION_DELIVERY_OUTCOME_UNKNOWN";
