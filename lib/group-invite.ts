function invitePath(groupId: string) {
  return `/api/groups/${encodeURIComponent(groupId)}/invite-link`;
}

export async function groupInviteCapability(
  groupId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const response = await fetch(`${invitePath(groupId)}/capability`, {
    cache: "no-store",
    redirect: "error",
    signal,
  });
  if (response.status !== 200) return false;
  const body = (await response.json().catch(() => null)) as {
    supported?: unknown;
    eligible?: unknown;
  } | null;
  return body?.supported === true && body?.eligible === true;
}

export async function requestGroupInvite(
  groupId: string,
  signal: AbortSignal,
  reset?: { key: string; headers: Record<string, string> },
): Promise<string> {
  const path = invitePath(groupId);
  const response = await fetch(reset ? `${path}/reset` : path, {
    cache: "no-store",
    redirect: "error",
    signal,
    ...(reset && {
      method: "POST",
      headers: { ...reset.headers, "Idempotency-Key": reset.key },
      body: "{}",
    }),
  });
  if (response.status !== 200)
    throw Object.assign(new Error(), { status: response.status });
  const body = (await response.json().catch(() => null)) as {
    inviteLink?: unknown;
    actionId?: unknown;
    duplicate?: unknown;
  } | null;
  const link = body?.inviteLink;
  const url =
    typeof link === "string" &&
    /^https:\/\//iu.test(link) &&
    !/[\s\\]/u.test(link) &&
    URL.canParse(link)
      ? new URL(link)
      : null;
  if (
    typeof link !== "string" ||
    !url ||
    url.username ||
    url.password ||
    (reset &&
      (typeof body?.actionId !== "string" ||
        !body.actionId.trim() ||
        typeof body.duplicate !== "boolean"))
  ) {
    throw new Error("Invalid group invite response");
  }
  return link;
}
