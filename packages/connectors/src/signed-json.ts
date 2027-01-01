// JSON.parse keeps the last occurrence of a duplicate key, even if one spelling
// was escaped. Valid JSON has one structural colon per retained object member.
export function parseSignedJson(raw: string): unknown {
  let fields = 0;
  const parsed = JSON.parse(raw, (_, value) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      fields += Object.keys(value).length;
    return value;
  });
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === "\\") i++;
    else if (raw[i] === '"') quoted = !quoted;
    else if (!quoted && raw[i] === ":") fields--;
  }
  if (fields) throw new Error("Duplicate field");
  return parsed;
}
