export function containsControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

const MAX_POINTER_LENGTH = 512;
const reserved = new Set(["__proto__", "constructor", "prototype"]);

export function decodePointer(pointer: string): string[] | undefined {
  if (
    typeof pointer !== "string" ||
    !pointer.startsWith("/") ||
    pointer.length > MAX_POINTER_LENGTH ||
    containsControlCharacters(pointer)
  )
    return undefined;
  const segments = pointer.slice(1).split("/");
  for (const [index, part] of segments.entries()) {
    if (part.length > 128 || /~(?![01])/.test(part)) return undefined;
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
    if (reserved.has(key)) return undefined;
    segments[index] = key;
  }
  return segments;
}

// Check encoded boundaries so an escaped slash stays part of a single key.
export function hasTargetCollision(
  rules: readonly { target: string }[],
): boolean {
  const targets = new Set(rules.map(({ target }) => target));
  if (targets.size !== rules.length) return true;
  for (const target of targets) {
    // Invalid pointers are rejected by decodePointer. Never scan their prefixes.
    if (typeof target !== "string" || target.length > MAX_POINTER_LENGTH)
      continue;
    for (
      let end = target.indexOf("/", 1);
      end !== -1;
      end = target.indexOf("/", end + 1)
    ) {
      if (targets.has(target.slice(0, end))) return true;
    }
  }
  return false;
}
