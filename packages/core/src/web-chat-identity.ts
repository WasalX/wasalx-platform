import { createHash } from "node:crypto";

export function sha256(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

export function scopedId(
  scope: { tenantId: string; connectionId: string },
  purpose: string,
  ...parts: string[]
) {
  return sha256(
    JSON.stringify([
      "web-chat:v1",
      scope.tenantId,
      scope.connectionId,
      purpose,
      ...parts,
    ]),
  );
}
