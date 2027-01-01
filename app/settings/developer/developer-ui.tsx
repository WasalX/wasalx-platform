"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { listPagePath } from "../../../lib/list-page.ts";
import { operatorFailure } from "../../../lib/operator-ui.ts";
import type { DeveloperMethod } from "../../../lib/developer-contract.ts";
import {
  LIST_CURSOR_HEADER,
  type ListPage,
} from "../../../packages/core/src/list-page.ts";
import { Button } from "../../design-system/primitives";
import { useI18n } from "../../I18nProvider";
import { MarketingIcon } from "../../MarketingIcon";
import { privilegedStepUpHref } from "../../tenant-ui";
import { useSetupLoad } from "../use-conversation-setup";
import setup from "../ConversationSetup.module.css";
import styles from "./Developer.module.css";

/** Answers this screen explains itself; every other failure uses the shared wording. */
const KNOWN_PROBLEMS = [
  "API_KEY_LIMIT",
  "WEBHOOK_LIMIT",
  "WEBHOOK_URL_INVALID",
  "VERSION_CONFLICT",
  "TEST_ALREADY_SENT",
  "WEBHOOK_PAUSED",
  "WEBHOOK_CIRCUIT_OPEN",
  "DELIVERY_NOT_FINISHED",
];

export type DeveloperProblem = { code: string; message: string };

/** One change at a time. `run` resolves to the answer, or null after a failure. */
export function useDeveloperChange(mutationHeaders: Record<string, string>) {
  const { locale, t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<DeveloperProblem | null>(null);
  const inFlight = useRef(false);
  const run = async <T,>(
    method: Exclude<DeveloperMethod, "GET">,
    path: string,
    body: Record<string, unknown> = {},
  ): Promise<T | null> => {
    if (inFlight.current) return null;
    inFlight.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch(`/api/developer/${path}`, {
        method,
        headers: mutationHeaders,
        body: JSON.stringify(body),
      });
      const answer = (await response.json()) as { code?: string };
      if (response.ok) return answer as T;
      const code = answer.code ?? "";
      if (KNOWN_PROBLEMS.includes(code))
        setProblem({ code, message: t(`developer.problem.${code}`) });
      else
        setProblem(
          operatorFailure(
            { status: response.status, code },
            t("developer.problem.failed"),
            locale,
          ),
        );
      return null;
    } catch {
      // The change may have been made: the list shows what is true.
      setProblem({ code: "UNKNOWN", message: t("developer.problem.unknown") });
      return null;
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { busy, clear: () => setProblem(null), problem, run };
}
export type DeveloperChange = ReturnType<typeof useDeveloperChange>;

export function ChangeProblem({
  area,
  problem,
}: {
  area: string;
  problem: DeveloperProblem | null;
}) {
  const { t } = useI18n();
  if (!problem) return null;
  return (
    <div className={setup.status} data-tone="danger" role="alert">
      <p>{problem.message}</p>
      {problem.code === "REAUTHENTICATION_REQUIRED" ? (
        <a
          className="wx-button"
          href={privilegedStepUpHref(
            `/app?view=settings&tab=developer&filter=${area}`,
          )}
        >
          {t("conversationSetup.signIn")}
        </a>
      ) : null}
    </div>
  );
}

/** A list that refreshes while it shows its first page; older pages stay until the next reload. */
export function useDeveloperList<Row extends { id: string }>(
  path: string,
  refresh: boolean,
) {
  const [adding, setAdding] = useState<"idle" | "busy" | "failed">("idle");
  const [extended, setExtended] = useState(false);
  const page = useCallback(
    async (signal?: AbortSignal, cursor?: string): Promise<ListPage<Row>> => {
      const response = await fetch(
        listPagePath(`/api/developer/${path}`, { cursor }),
        { cache: "no-store", signal },
      );
      if (!response.ok)
        throw Object.assign(new Error("developer_list_unavailable"), {
          status: response.status,
        });
      return {
        items: (await response.json()) as Row[],
        next_cursor: response.headers.get(LIST_CURSOR_HEADER),
      };
    },
    [path],
  );
  const list = useSetupLoad(
    useCallback(
      async (signal: AbortSignal) => {
        const first = await page(signal);
        setExtended(false);
        setAdding("idle");
        return first;
      },
      [page],
    ),
    refresh && !extended,
  );
  const more = async () => {
    const from = list.data;
    if (!from?.next_cursor) return;
    setAdding("busy");
    try {
      const next = await page(undefined, from.next_cursor);
      setExtended(true);
      list.update((current) =>
        current === from
          ? { ...next, items: [...current.items, ...next.items] }
          : current,
      );
      setAdding("idle");
    } catch {
      setAdding("failed");
    }
  };
  return { adding, list, more };
}

export function MoreRows({
  paging,
}: {
  paging: Pick<
    ReturnType<typeof useDeveloperList<{ id: string }>>,
    "adding" | "more"
  > & { list: { data: { next_cursor: string | null } | null } };
}) {
  const { t } = useI18n();
  if (!paging.list.data?.next_cursor) return null;
  return (
    <>
      {paging.adding === "failed" ? (
        <p className={setup.status} data-tone="danger" role="alert">
          {t("conversationSetup.load.stale")}
        </p>
      ) : null}
      <Button
        className={setup.more}
        loading={paging.adding === "busy"}
        onClick={() => void paging.more()}
      >
        {t("conversationSetup.more")}
      </Button>
    </>
  );
}

export function CopyButton({ value, source }: { value: string; source: React.RefObject<HTMLElement | null> }) {
  const { t } = useI18n();
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (result !== "copied") return;
    const timer = window.setTimeout(() => setResult(null), 3_000);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async () => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        setResult("copied");
        return;
      }
    } catch {
      // A denied clipboard permission can still allow copying the current selection.
    }
    const element = source.current;
    if (!element) return;
    if (element instanceof HTMLInputElement) {
      element.focus();
      element.select();
    } else {
      window.getSelection()?.selectAllChildren(element);
    }
    try {
      setResult(document.execCommand?.("copy") ? "copied" : "failed");
    } catch {
      setResult("failed");
    }
  };
  return (
    <>
      <Button onClick={() => void copy()}>
        <span className={setup.withIcon}>
          <MarketingIcon name={result === "copied" ? "check" : "copy"} />
          {t(result === "copied" ? "developer.copied" : "developer.copy")}
        </span>
      </Button>
      <span className={styles.copyResult} role="status">
        {result === "failed" ? t("developer.copyFailed") : null}
      </span>
    </>
  );
}

/** A key or signing secret, on screen this one time. */
export function SecretOnce({
  label,
  value,
  warning,
}: {
  label: string;
  value: string;
  warning: string;
}) {
  const source = useRef<HTMLInputElement>(null);
  return (
    <div className={styles.secret}>
      <p className={setup.status} data-tone="warning">
        {warning}
      </p>
      <label>
        <span>{label}</span>
        <input
          ref={source}
          data-modal-initial-focus
          dir="ltr"
          onFocus={(event) => event.target.select()}
          readOnly
          spellCheck={false}
          value={value}
        />
      </label>
      <div className={setup.actions}>
        <CopyButton source={source} value={value} />
      </div>
    </div>
  );
}

export function Choices<Value extends string>({
  hint,
  legend,
  onChange,
  options,
  problem,
  value,
}: {
  hint?: string;
  legend: string;
  onChange: (value: Value[]) => void;
  options: readonly { code: string; label: string; value: Value }[];
  problem: string | null;
  value: readonly Value[];
}) {
  return (
    <fieldset className={setup.teams}>
      <legend>{legend}</legend>
      {hint ? <p className={styles.hint}>{hint}</p> : null}
      {options.map((option) => (
        <label key={option.value}>
          <input
            checked={value.includes(option.value)}
            data-problem={problem ? true : undefined}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...value, option.value]
                  : value.filter((other) => other !== option.value),
              )
            }
            type="checkbox"
          />
          <span className={styles.choice}>
            {option.label}
            <code dir="ltr">{option.code}</code>
          </span>
        </label>
      ))}
      {problem ? (
        <p className={setup.fieldError} role="alert">
          {problem}
        </p>
      ) : null}
    </fieldset>
  );
}
