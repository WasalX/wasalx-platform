"use client";

import { useDeferredValue, useEffect, useState } from "react";

/**
 * The value once it has stayed the same for `delayMs`, for search and filter fields.
 * A newer value or an unmount cancels the wait, so an effect that depends on the result never starts for text
 * that was already replaced. The result is deferred: filtering a long list does not hold up typing.
 */
export function useDebouncedValue<T>(value: T, delayMs = 200): T {
  const [settled, setSettled] = useState(() => value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(() => value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return useDeferredValue(settled);
}
