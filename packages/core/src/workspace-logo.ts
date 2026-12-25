/** The largest picture, in bytes, that a workspace logo may be once the portal has shrunk it. */
export const WORKSPACE_LOGO_MAX_BYTES = 200_000;
/** The portal draws the logo into a square of this many pixels. */
export const WORKSPACE_LOGO_SIZE = 192;

const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Only the exact square PNG that the portal makes. */
export function workspaceLogoValid(bytes: Uint8Array) {
  if (bytes.length < 45 || bytes.length > WORKSPACE_LOGO_MAX_BYTES)
    return false;
  if (PNG_START.some((value, index) => bytes[index] !== value)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = (offset: number) =>
    String.fromCharCode(...bytes.subarray(offset, offset + 4));
  return (
    type(12) === "IHDR" &&
    view.getUint32(16) === WORKSPACE_LOGO_SIZE &&
    view.getUint32(20) === WORKSPACE_LOGO_SIZE &&
    type(bytes.length - 8) === "IEND"
  );
}
