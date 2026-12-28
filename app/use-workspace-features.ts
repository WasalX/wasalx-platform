import { useEffect, useState } from "react";
import type { ProductFeature } from "../packages/core/src/product-features.ts";
import { workspaceFeaturesCache } from "./view-prefetch";

/**
 * Whether the workspace has a feature that a screen's changes depend on.
 * Until the answer arrives, or if it cannot be read, the screen stays usable: the server refuses a switched-off change.
 */
export function useWorkspaceFeature(
  key: ProductFeature | null,
  scope = "default",
) {
  const cached = key ? workspaceFeaturesCache.read(scope) : null;
  const cachedEnabled =
    key && cached ? cached.features[key] !== false : undefined;
  const [answer, setAnswer] = useState<{
    scope: string;
    key: ProductFeature;
    enabled: boolean;
  }>();
  useEffect(() => {
    if (!key) return;
    const current = workspaceFeaturesCache.read(scope);
    if (current?.fresh) return;
    let active = true;
    void workspaceFeaturesCache
      .fetch(scope, async (signal) => {
        const response = await fetch("/api/features", {
          cache: "no-store",
          signal,
        });
        if (!response.ok) return null;
        const { features } = (await response.json()) as {
          features?: Partial<Record<ProductFeature, boolean>>;
        };
        return features ?? {};
      })
      .then((features) => {
        if (active && features) {
          setAnswer({ scope, key, enabled: features[key] !== false });
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [key, scope]);
  if (!key) return true;
  if (answer?.scope === scope && answer.key === key) return answer.enabled;
  return cachedEnabled ?? true;
}
