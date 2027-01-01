export function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid web chat exchange");
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

export function messageText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 65_536 &&
    value.trim() !== "" &&
    !/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\t\r\n]/gu, ""))
  );
}

export const requestOptions = {
  credentials: "omit",
  redirect: "error",
  cache: "no-store",
  referrerPolicy: "no-referrer",
  mode: "cors",
} as const;
