"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { formatNumber } from "../../lib/i18n/format";
import { arabicMappingMessages } from "../../lib/i18n/messages/ar/provider-mapping";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review";
import { englishMappingMessages } from "../../lib/i18n/messages/en/provider-mapping";
import { englishReview } from "../../lib/i18n/messages/en/provider-review";
import { pingOrigin } from "../../lib/provider-ping";
import { Button } from "../design-system/primitives";
import {
  DirtyCloseConfirmation,
  useDialogCloseGuard,
} from "../dialog-close-guard";
import { useI18n } from "../I18nProvider";
import {
  configurationSchema,
  providerMessages,
  type ProviderDraft,
} from "./configuration";
import {
  ProviderConfiguration,
  type ConfigurationStep,
} from "./ProviderConfiguration";
import { ProviderMapping } from "./ProviderMapping";
import {
  pingMessages,
  ProviderPing,
  type ProviderPingResult,
} from "./ProviderPing";
import { ProviderReview } from "./ProviderReview";
import styles from "./ProviderWizard.module.css";

export type ProviderWizardProps = {
  tenantId: string;
  /** Opaque session identity, never a credential. */
  sessionKey: string;
  /** Change for every new draft or replacement revision. */
  draftKey: string;
  mutationHeaders: Record<string, string>;
  onCancel: () => void;
  onPublish: (
    draft: ProviderDraft,
  ) => Promise<"published" | "conflict" | "failed">;
};

export function ProviderWizard(props: ProviderWizardProps) {
  const { tenantId, sessionKey, draftKey } = props;
  return (
    <Wizard key={JSON.stringify([tenantId, sessionKey, draftKey])} {...props} />
  );
}

type Step = ConfigurationStep | "mapping" | "ping" | "review";
const edit = {
  details: 2,
  inbound: 3,
  outbound: 4,
  mapping: "mapping",
} as const;

function Wizard({ mutationHeaders, onPublish, onCancel }: ProviderWizardProps) {
  const { t, locale, direction } = useI18n();
  const m = providerMessages[locale];
  const mapping = { en: englishMappingMessages, ar: arabicMappingMessages }[
    locale
  ];
  const review = { en: englishReview, ar: arabicReview }[locale];
  const steps: [Step, string][] = [
    [1, m.step1],
    [2, m.step2],
    [3, m.step3],
    [4, m.step4],
    ["mapping", mapping.title],
    ["ping", pingMessages[locale].title],
    ["review", review.title],
  ];
  const [step, setStep] = useState<Step>(1);
  const index = steps.findIndex(([id]) => id === step);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  // Keep unfinished rows editable across Back without failing step 4's whole-draft check.
  const [rows, setRows] = useState<
    ProviderDraft["definition"]["mappings"] | null
  >(null);
  const [mappingError, setMappingError] = useState(false);
  const [ping, setPing] = useState<{
    url: string;
    result: ProviderPingResult;
  } | null>(null);
  const [publication, setPublication] = useState<"pending" | "finished" | null>(
    null,
  );
  const pending = publication === "pending";
  const finished = publication === "finished";
  const guard = useDialogCloseGuard(
    onCancel,
    pending,
    !!draft && !finished,
    draft,
  );
  const content = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const heading = content.current?.querySelector("h2");
    if (heading) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }, [step]);

  function go(target: Step) {
    if (pending || finished) return;
    if (target !== "review") setPing(null);
    setMappingError(false);
    setStep(target);
  }

  function renderStep() {
    if (typeof step === "number")
      return (
        <ProviderConfiguration
          step={step}
          value={draft}
          onChange={setDraft}
          onBack={() => index > 0 && go(steps[index - 1][0])}
          onNext={(value) => {
            if (step === 1 && value !== draft) setRows(null);
            go(steps[index + 1][0]);
          }}
        />
      );

    if (!draft) return null;
    const { definition } = draft;
    const { url } = definition.outbound;
    const origin = pingOrigin({ url });
    const checked =
      origin && ping?.url === url && ping.result.code === "REACHABLE"
        ? { origin, result: ping.result }
        : null;

    if (step === "mapping") {
      const mapped = rows ? { ...definition, mappings: rows } : definition;
      function acceptMappings() {
        const parsed = configurationSchema.safeParse({
          ...draft,
          definition: mapped,
        });
        if (
          !parsed.success ||
          /secret:\/\//iu.test(JSON.stringify(mapped.mappings))
        ) {
          setMappingError(true);
          content.current
            ?.querySelector<HTMLElement>(
              'input[aria-invalid="true"],select[aria-invalid="true"]',
            )
            ?.focus();
          return;
        }
        setDraft(parsed.data);
        setRows(null);
        go("ping");
      }
      return (
        <>
          <ProviderMapping
            definition={mapped}
            onChange={({ mappings }) => {
              setMappingError(false);
              setRows(mappings);
            }}
          />
          {mappingError && (
            <div role="alert" className="field-error">
              {m.fixMappings}
            </div>
          )}
          <div className={styles.actions}>
            <Button onClick={() => go(4)}>{t("shell.back")}</Button>
            <Button variant="primary" onClick={acceptMappings}>
              {m.continue}
            </Button>
          </div>
        </>
      );
    }

    if (step === "ping")
      return (
        <>
          <ProviderPing
            url={url}
            mutationHeaders={mutationHeaders}
            onResult={(result) => setPing(result && { url, result })}
          />
          <div className={styles.actions}>
            <Button onClick={() => go("mapping")}>{t("shell.back")}</Button>
            <Button disabled={!checked} onClick={() => checked && go("review")}>
              {m.review}
            </Button>
          </div>
        </>
      );

    return (
      <ProviderReview
        definition={definition}
        ping={checked}
        onBack={finished ? onCancel : () => go("ping")}
        onEdit={(key) => go(edit[key])}
        onPublish={async () => {
          if (!checked || publication) return "failed";
          setPublication("pending");
          try {
            const outcome = await onPublish(structuredClone(draft));
            if (outcome === "published" || outcome === "conflict") {
              setPublication("finished");
              return outcome;
            }
          } catch {
            // Errors may contain the request or response. Show only the review's safe status.
          }
          setPublication(null);
          return "failed";
        }}
      />
    );
  }

  return (
    <div
      className={styles.page}
      dir={direction}
      lang={locale}
      data-wide={step === "mapping" || undefined}
    >
      <header className={styles.header}>
        <h1>{m.title}</h1>
        <Button disabled={pending} onClick={guard.requestClose}>
          {finished ? t("shell.place.channels") : t("automation.common.cancel")}
        </Button>
        <div className={styles.progress}>
          <ol role="list" aria-label={m.title}>
            {steps.map(([id, label], i) => (
              <li
                key={id}
                aria-current={step === id ? "step" : undefined}
                data-done={i < index || undefined}
              >
                <span className="wx-visually-hidden">{label}</span>
              </li>
            ))}
          </ol>
          <span aria-live="polite">
            {t("tenant.setup.eyebrow", {
              step: formatNumber(index + 1, locale),
              total: formatNumber(steps.length, locale),
            })}
          </span>
        </div>
      </header>
      <DirtyCloseConfirmation guard={guard} />
      <div className={styles.content} ref={content}>
        {renderStep()}
      </div>
    </div>
  );
}
