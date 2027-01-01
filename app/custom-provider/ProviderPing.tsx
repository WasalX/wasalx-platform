"use client";

import {
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { readBoundedJson } from "../../lib/bounded-json";
import { formatNumber } from "../../lib/i18n/format";
import { arabicPing } from "../../lib/i18n/messages/ar/provider-ping";
import { englishPing } from "../../lib/i18n/messages/en/provider-ping";
import {
  pingOrigin,
  pingResult,
  type ProviderPingResult,
} from "../../lib/provider-ping";
import { Card, SectionHead } from "../design-system/kit";
import { Button, StatusBadge } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import styles from "./ProviderPing.module.css";

export type { ProviderPingResult };
export type ProviderPingProps = {
  url: string;
  mutationHeaders: Record<string, string>;
  onResult: (result: ProviderPingResult | null) => void;
};

export const pingMessages = { en: englishPing, ar: arabicPing };

type Failure = "INVALID_URL" | "limited" | "unavailable" | "denied";

async function checkServer(
  url: string,
  headers: ProviderPingProps["mutationHeaders"],
  signal: AbortSignal,
): Promise<ProviderPingResult | Failure> {
  try {
    const response = await fetch("/api/custom-providers/test-ping", {
      method: "POST",
      cache: "no-store",
      redirect: "error",
      headers,
      body: JSON.stringify({ url }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 400) return "INVALID_URL";
    if (response.status === 429) return "limited";
    if (response.status === 401 || response.status === 403) return "denied";
    if (!response.ok) return "unavailable";
    const result = pingResult.safeParse(await readBoundedJson(response, 1024));
    return result.success ? result.data : "unavailable";
  } catch {
    return "unavailable";
  }
}

export function ProviderPing(props: ProviderPingProps) {
  // A path edit also invalidates the draft's result, even on the same origin.
  return <Check key={props.url} {...props} />;
}

function Check({ url, mutationHeaders, onResult }: ProviderPingProps) {
  const { locale } = useI18n();
  const labels = pingMessages[locale];
  const heading = useId();
  const origin = pingOrigin({ url });
  const [state, setState] = useState<
    ProviderPingResult | Failure | "checking" | null
  >(null);
  const active = useRef<AbortController | null>(null);
  const result = typeof state === "object" ? state : null;
  const report = useEffectEvent(onResult);
  useLayoutEffect(() => {
    report(result);
  }, [result]);
  useLayoutEffect(() => () => active.current?.abort(), []);

  async function check() {
    if (!origin || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setState("checking");
    const outcome = await checkServer(
      origin,
      mutationHeaders,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    active.current = null;
    setState(outcome);
  }

  const code = !origin
    ? "INVALID_URL"
    : typeof state === "string"
      ? state
      : result?.code;
  const busy = state === "checking";
  return (
    <Card aria-labelledby={heading} className={styles.check}>
      <SectionHead id={heading} title={labels.title} />
      {origin && (
        <bdi dir="ltr" className={styles.origin}>
          {origin}
        </bdi>
      )}
      <p className={styles.scope}>{labels.scope}</p>
      <div className={styles.actions}>
        <Button
          variant="primary"
          loading={busy}
          disabled={!origin}
          onClick={check}
        >
          {busy ? labels.checking : state ? labels.again : labels.check}
        </Button>
        <div className={styles.outcome} role="status" aria-atomic="true">
          {code === "REACHABLE" ? (
            <StatusBadge tone="success">{labels[code]}</StatusBadge>
          ) : code && !busy ? (
            <span className={styles.problem}>{labels[code]}</span>
          ) : null}
          {result && (
            <bdi>
              {formatNumber(result.latencyMs, locale, {
                style: "unit",
                unit: "millisecond",
                unitDisplay: "short",
              })}
            </bdi>
          )}
        </div>
      </div>
    </Card>
  );
}
