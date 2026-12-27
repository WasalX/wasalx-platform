import { useEffect, useState } from "react";
import type { ProductFeature } from "../packages/core/src/product-features.ts";

/**
 * Whether the workspace has a feature that a screen's changes depend on.
 * Until the answer arrives, or if it cannot be read, the screen stays usable: the server refuses a switched-off change.
 */
export function useWorkspaceFeature(key: ProductFeature | null) {
  const [answer, setAnswer] = useState<{
    key: ProductFeature;
    enabled: boolean;
  }>();
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    fetch("/api/features", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const { features } = (await response.json()) as {
          features?: Partial<Record<ProductFeature, boolean>>;
        };
        if (!controller.signal.aborted)
          setAnswer({ key, enabled: features?.[key] !== false });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [key]);
  return answer?.key === key ? (answer?.enabled ?? true) : true;
}
