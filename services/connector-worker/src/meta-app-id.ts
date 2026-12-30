export function metaAppIdFromProof(value: unknown): string {
  const proof =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const metadata =
    proof.credentialMetadata &&
    typeof proof.credentialMetadata === "object" &&
    !Array.isArray(proof.credentialMetadata)
      ? (proof.credentialMetadata as Record<string, unknown>)
      : {};
  return typeof metadata.appId === "string" &&
    /^[0-9]{1,32}$/u.test(metadata.appId)
    ? metadata.appId
    : "";
}
