"use client";

import { useId, useRef, useState } from "react";
import { formatList, formatNumber } from "../../lib/i18n/format";
import { arabicMappingMessages } from "../../lib/i18n/messages/ar/provider-mapping";
import { arabicReview } from "../../lib/i18n/messages/ar/provider-review";
import { englishMappingMessages } from "../../lib/i18n/messages/en/provider-mapping";
import { englishReview } from "../../lib/i18n/messages/en/provider-review";
import { pingOrigin, type ProviderPingResult } from "../../lib/provider-ping";
import type { CustomProviderDefinition } from "../../packages/connectors/src/custom-http";
import { Card, Row, SectionHead } from "../design-system/kit";
import {
  Button,
  guardBusyButton,
  StatusBadge,
} from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { pingMessages } from "./ProviderPing";
import styles from "./ProviderReview.module.css";

type EditStep = "details" | "inbound" | "outbound" | "mapping";
type Publication = "published" | "conflict" | "failed";

export type ProviderReviewProps = {
  definition: CustomProviderDefinition;
  ping: { origin: string; result: ProviderPingResult } | null;
  onEdit: (step: EditStep) => void;
  onBack: () => void;
  // The shell owns the validated binding and revision. Remount for a new draft.
  onPublish: () => Promise<Publication>;
};

export function ProviderReview({
  definition,
  ping,
  onEdit,
  onBack,
  onPublish,
}: ProviderReviewProps) {
  const { locale, t } = useI18n();
  const m = { en: englishReview, ar: arabicReview }[locale];
  const mapping = { en: englishMappingMessages, ar: arabicMappingMessages }[
    locale
  ];
  const labels = pingMessages[locale];
  const title = useId();
  const feedback = useId();
  const signingIssue = useId();
  const pingIssue = useId();
  const [state, setState] = useState<Publication | "pending" | null>(null);
  const locked = useRef(false);
  const busy = state === "pending";
  const finished = state === "published" || state === "conflict";

  // Only show structured settings. Even the display name can contain pasted data.
  const { auth, channelKind, capabilities, inbound, mappings, outbound } =
    definition;
  const channel =
    channelKind === "SMS" || channelKind === "WHATSAPP"
      ? t(`channels.type.${channelKind}`)
      : m[channelKind];
  const features = {
    sendText: m.sendText,
    receiveText: m.receiveText,
    receipts: m.receipts,
    media: t("channels.catalog.capability.media"),
    groups: t("channels.catalog.capability.groups"),
  } satisfies Record<keyof typeof capabilities, string>;
  const enabled = (Object.keys(features) as (keyof typeof features)[])
    .filter((key) => capabilities[key])
    .map((key) => features[key]);

  // Independent webhook credentials never inherit outgoing HMAC settings.
  const { hmacAlgorithm, signatureHeader, timestampHeader } = inbound;
  const signed =
    hmacAlgorithm &&
    signatureHeader &&
    timestampHeader &&
    signatureHeader.toLowerCase() !== timestampHeader.toLowerCase();
  const origin = pingOrigin({ url: outbound.url });
  const code = !origin
    ? "INVALID_URL"
    : ping?.origin === origin
      ? ping.result.code
      : null;
  const reachable = code === "REACHABLE";
  const blocker = !signed ? signingIssue : !reachable ? pingIssue : undefined;

  async function publish() {
    if (locked.current || blocker) return;
    locked.current = true;
    setState("pending");
    try {
      const result = await onPublish();
      if (result === "published" || result === "conflict") {
        setState(result);
        return;
      }
    } catch {
      // A rejected callback can contain raw response text.
    }
    locked.current = false;
    setState("failed");
  }

  function edit(step: EditStep) {
    return (
      <Button
        disabled={busy || finished}
        aria-label={m[step]}
        onClick={() => onEdit(step)}
      >
        {m.edit}
      </Button>
    );
  }

  return (
    <Card aria-labelledby={title} className={styles.review} flush>
      <div className={styles.head}>
        <SectionHead id={title} title={m.title} />
      </div>
      <Row
        title={
          <>
            {channel} · {m.version}{" "}
            <bdi dir="ltr">{definition.identity.version}</bdi>
          </>
        }
        detail={formatList(enabled, locale) || m.none}
        end={edit("details")}
      />
      <Row title={m.webhook} end={edit("inbound")}>
        {signed ? (
          <small>
            <bdi dir="ltr">HMAC-{hmacAlgorithm}</bdi> · {m.window}{" "}
            {formatNumber(inbound.replayWindowSeconds, locale, {
              style: "unit",
              unit: "second",
              unitDisplay: "long",
            })}
          </small>
        ) : (
          <span id={signingIssue} className={styles.problem}>
            {m.incomplete}
          </span>
        )}
      </Row>
      <Row title={m.request} end={edit("outbound")}>
        {origin && (
          <bdi className={styles.origin} dir="ltr">
            {outbound.method} {origin}
          </bdi>
        )}
        <small>{m[auth.scheme]}</small>
      </Row>
      <Row title={m.mappings} end={edit("mapping")}>
        <small>
          {mapping.inbound} {formatNumber(mappings.inbound.length, locale)}
          {" · "}
          {mapping.outbound} {formatNumber(mappings.outbound.length, locale)}
        </small>
      </Row>
      <Row title={m.server}>
        {reachable ? (
          <>
            <StatusBadge tone="success">{labels.REACHABLE}</StatusBadge>
            <small>{labels.scope}</small>
          </>
        ) : (
          <span id={pingIssue} className={styles.problem}>
            {code ? labels[code] : m.unchecked}
          </span>
        )}
      </Row>
      <div className={styles.footer}>
        <div
          id={feedback}
          role="status"
          aria-atomic="true"
          className={
            state === "failed" || state === "conflict"
              ? styles.problem
              : undefined
          }
        >
          {state && m[state]}
        </div>
        <div className="wx-card-actions">
          <Button onClick={onBack} disabled={busy}>
            {t("shell.back")}
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={Boolean(blocker)}
            aria-disabled={finished || undefined}
            aria-describedby={state ? feedback : blocker}
            onClickCapture={guardBusyButton}
            onClick={publish}
          >
            {m.publish}
          </Button>
        </div>
      </div>
    </Card>
  );
}
