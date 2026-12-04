"use client";

import { useRouter } from "next/navigation";
import { startTransition } from "react";

// reset() alone re-renders the server payload that already failed; refresh refetches it in the same transition.
export function useBoundaryRetry(reset: () => void) {
  const router = useRouter();
  return () =>
    startTransition(() => {
      router.refresh();
      reset();
    });
}
