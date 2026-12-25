"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { RuleSetVersion, RuleSnapshot } from "../lib/rule-editing";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import { useI18n } from "./I18nProvider";
import { apiError } from "./tenant-ui";

const PAGE = 200;

export function idempotentHeaders(headers: Record<string, string>) {
  return { ...headers, "idempotency-key": crypto.randomUUID() };
}

/** The rule lists in use now, with every field a next version needs. */
export async function readActiveRuleSets(
  signal?: AbortSignal,
): Promise<RuleSetVersion[]> {
  const rows: RuleSetVersion[] = [];
  let before = "";
  for (;;) {
    const response = await fetch(
      `/api/rule-sets?state=ACTIVE&limit=${PAGE}${before ? `&before=${encodeURIComponent(before)}` : ""}`,
      { cache: "no-store", signal },
    );
    if (!response.ok) throw operatorLocalFailure(await apiError(response));
    const page = (await response.json()) as RuleSetVersion[];
    const fresh = page.filter(
      (item) => !rows.some((row) => row.id === item.id),
    );
    rows.push(...fresh);
    if (page.length < PAGE || !fresh.length)
      return rows.filter((row) => row.state === "ACTIVE");
    before = page.at(-1)!.id;
  }
}

export function useActiveRuleSets() {
  const { t } = useI18n();
  const [sets, setSets] = useState<RuleSetVersion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const next = await readActiveRuleSets(signal);
        if (!signal?.aborted) setSets(next);
      } catch (problem) {
        if (!signal?.aborted)
          setError(
            operatorFailureMessage(
              problem,
              t("tenant.rules.errors.versionsLoad"),
            ),
          );
      }
    },
    [t],
  );
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => controller.abort();
  }, [load]);
  return { error, load, sets };
}

/**
 * Saves the next version of a list as a draft. Saving the same rules again after a
 * lost answer reuses the key, so the service cannot create the draft twice.
 */
export function useRuleDraft(mutationHeaders: Record<string, string>) {
  const request = useRef<{ url: string; body: string; key: string } | null>(
    null,
  );
  const send = async (url: string, value: unknown) => {
    const body = JSON.stringify(value);
    if (request.current?.body !== body || request.current.url !== url)
      request.current = { url, body, key: crypto.randomUUID() };
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...mutationHeaders,
        "idempotency-key": request.current.key,
      },
      body,
    });
    if (!response.ok) throw operatorLocalFailure(await apiError(response));
    const result = (await response.json()) as {
      id?: string;
      resultId?: string;
    };
    request.current = null;
    return String(result.resultId ?? result.id ?? "");
  };
  return {
    saveNextVersion: (sourceId: string, rules: RuleSnapshot[]) =>
      send(`/api/rule-sets/${encodeURIComponent(sourceId)}/clone`, { rules }),
    saveNewList: (rule: Record<string, unknown>) => send("/api/rules", rule),
  };
}
