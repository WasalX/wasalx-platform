export type GroupInviteCapability = { supported: boolean; eligible: boolean };

export type GroupInviteLink = { inviteLink: string };

export type GroupInviteReset = GroupInviteLink & {
  actionId: string;
  duplicate: boolean;
};

export interface GroupInviteAdapter<Request> {
  readonly provider: string;
  isEligible(request: Request, connectionId: string): Promise<boolean>;
  read(
    request: Request,
    connectionId: string,
    groupId: string,
  ): Promise<GroupInviteLink>;
  reset(
    request: Request,
    connectionId: string,
    groupId: string,
    key: string | undefined,
  ): Promise<GroupInviteReset>;
}
