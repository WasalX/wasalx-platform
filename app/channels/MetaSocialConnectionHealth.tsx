"use client";

import { useId, useRef, useState } from "react";
import { z } from "zod";
import { formatDateTime } from "../../lib/i18n/format";
import { arabicSocialHealth } from "../../lib/i18n/messages/ar/meta-social-health";
import { englishSocialHealth } from "../../lib/i18n/messages/en/meta-social-health";
import { ReserveMessagingConnection } from "../../packages/core/src/messaging-providers";
import {
  MetaSocialHealth,
  metaSocialModes,
} from "../../packages/core/src/meta-social-setup";
import { useI18n, useRelativeClock } from "../I18nProvider";
import styles from "../MetaPanel.module.css";
import { Button, StatusBadge } from "../design-system/primitives";

const target = ReserveMessagingConnection.safeExtend({
  provider: z.enum([
    metaSocialModes.direct.provider,
    metaSocialModes.messenger.provider,
  ]),
});
const key = z.string().regex(/\S/u);
const scope = z.object({
  workspaceKey: key,
  authorityKey: key,
  sessionKey: key,
  binding: target,
});

export type MetaSocialHealthCheck = (
  binding: Readonly<z.output<typeof target>>,
) => Promise<MetaSocialHealth>;

export type MetaSocialConnectionHealthProps = z.input<typeof scope> & {
  /** Supply only for an authorized operator. Keep stable for this session. */
  onCheck?: MetaSocialHealthCheck;
};

// Keys are non-secret UI revisions, never credentials or authorization claims.
// The host must rotate them on workspace, permission or login changes.
export function MetaSocialConnectionHealth(
  props: MetaSocialConnectionHealthProps,
) {
  const { onCheck } = props;
  const [source, setSource] = useState({ onCheck, generation: 0 });
  if (source.onCheck !== onCheck) {
    setSource({ onCheck, generation: source.generation + 1 });
    return null;
  }
  const parsed = scope.safeParse(props);
  if (!parsed.success || typeof onCheck !== "function") return null;

  // Remount even on A → B → A. Late responses can only update the old panel.
  return (
    <Panel
      key={JSON.stringify([parsed.data, source.generation])}
      binding={parsed.data.binding}
      onCheck={onCheck}
    />
  );
}

function Panel({
  binding,
  onCheck,
}: {
  binding: z.output<typeof target>;
  onCheck: MetaSocialHealthCheck;
}) {
  const heading = useId();
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicSocialHealth : englishSocialHealth;
  const [result, setResult] = useState<
    MetaSocialHealth | { status: "CHECKING"; retry: boolean } | null
  >(null);
  const busy = result?.status === "CHECKING";
  const retry = busy ? result.retry : !!result && result.status !== "VERIFIED";
  const locked = useRef(false);

  async function check() {
    if (locked.current) return;
    locked.current = true;
    setResult({ status: "CHECKING", retry });
    try {
      setResult(MetaSocialHealth.parse(await onCheck(Object.freeze(binding))));
    } catch {
      setResult({ status: "PROBE_FAILED" });
    } finally {
      locked.current = false;
    }
  }

  const failure =
    result && !busy && result.status !== "VERIFIED" ? result.status : null;
  return (
    <section className={styles.panel} aria-labelledby={heading}>
      <div className={styles.head}>
        <h3 id={heading}>{m[binding.provider]}</h3>
        <Button onClick={check} loading={busy}>
          {retry ? t("common.actions.retry") : m.check}
        </Button>
      </div>
      <div role="status" aria-atomic="true">
        {busy && <span className="wx-visually-hidden">{m.checking}</span>}
        {failure && <span className="field-error">{m[failure]}</span>}
        {result?.status === "VERIFIED" && <Facts result={result} />}
      </div>
    </section>
  );
}

function Facts({
  result,
}: {
  result: Extract<MetaSocialHealth, { status: "VERIFIED" }>;
}) {
  const { locale, t } = useI18n();
  const m = locale === "ar" ? arabicSocialHealth : englishSocialHealth;
  const now = useRelativeClock();
  const expiry = result.expiresAt === null ? null : result.expiresAt * 1000;
  const expired = expiry !== null && expiry <= now;

  function activity(label: string, active: boolean) {
    return (
      <div>
        <dt>{label}</dt>
        <dd>
          <StatusBadge tone={active ? "success" : "warning"}>
            {t(active ? "common.status.active" : "common.status.inactive")}
          </StatusBadge>
        </dd>
      </div>
    );
  }

  return (
    <dl className={styles.facts}>
      <div>
        <dt>{m.verification}</dt>
        <dd>
          <StatusBadge>{m.verified}</StatusBadge>
        </dd>
      </div>
      {activity(m.subscription, result.subscribed)}
      {activity(m.route, result.routeActive)}
      <div>
        <dt>{expired ? m.expired : m.expiry}</dt>
        <dd>
          {expiry === null ? (
            t("tenant.connection.notReported")
          ) : (
            <time dateTime={new Date(expiry).toISOString()}>
              {formatDateTime(expiry, locale)}
            </time>
          )}
        </dd>
      </div>
    </dl>
  );
}
