"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { IconTile } from "./design-system/kit";
import { useVisibleRefresh } from "./use-visible-refresh";
import {
  apiError,
  type ConnectionDetailRow,
  isDuplicateIdentityRejection,
} from "./tenant-ui";
import { formatNumber } from "../lib/i18n/format.ts";
import { connectionTransportIsReady } from "../lib/connection-readiness.ts";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../lib/operator-ui.ts";
import styles from "./ConnectNumber.module.css";

type Qr = {
  imageDataUrl: string | null;
  expiresAt: string | null;
  expired: boolean;
};
export type PhoneLinkPhase =
  "preparing" | "link" | "connecting" | "connected" | "help";

const phaseOf = (detail: ConnectionDetailRow | null): PhoneLinkPhase => {
  if (!detail) return "preparing";
  const state = String(detail.state).toUpperCase();
  const provider = String(detail.provider_state ?? "").toUpperCase();
  if (
    ["ACTION_REQUIRED", "FAILED", "PAUSED", "REVOKED"].includes(state) ||
    provider.startsWith("PASSKEY") ||
    String(detail.latest_operation_state).toUpperCase() === "FAILED_TERMINAL"
  )
    return "help";
  if (state === "WORKING" || state === "DEGRADED")
    return connectionTransportIsReady(detail) ? "connected" : "connecting";
  if (state === "AWAITING_AUTH" && provider === "SCAN_QR_CODE") return "link";
  return state === "CONNECTING" ? "connecting" : "preparing";
};

const qrIsCurrent = (qr: Qr | null, now: number) =>
  Boolean(
    qr?.imageDataUrl &&
    !qr.expired &&
    qr.expiresAt &&
    new Date(qr.expiresAt).getTime() > now,
  );

/** Links the phone right after the number is created. Everything rarer, such as a passkey, stays in the number's details. */
export function ConnectPhone({
  codeShown,
  id,
  mutationHeaders,
  phaseChanged,
  settled,
}: {
  /** The code to type in WhatsApp is on screen. */
  codeShown: (shown: boolean) => void;
  id: string;
  mutationHeaders: Record<string, string>;
  phaseChanged: (phase: PhoneLinkPhase) => void;
  /** Nothing typed here is unsaved any more. */
  settled: () => void;
}) {
  const { t, locale } = useI18n();
  const [detail, setDetail] = useState<ConnectionDetailRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [qr, setQr] = useState<Qr | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  // A phone cannot scan its own screen, so it starts with the code.
  const [method, setMethod] = useState<"qr" | "code">(() =>
    window.matchMedia("(max-width: 760px)").matches ? "code" : "qr",
  );
  const phase = phaseOf(detail);
  const base = `/api/connections/${encodeURIComponent(id)}`;

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const response = await fetch(base, { cache: "no-store", signal });
        if (response.status === 401) setSignedOut(true);
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        setDetail((await response.json()) as ConnectionDetailRow);
        setSignedOut(false);
        setError(null);
      } catch (failure) {
        if (signal?.aborted) return;
        setError(operatorFailureMessage(failure, t("channels.link.error")));
      }
    },
    [base, t],
  );
  useEffect(() => {
    const controller = new AbortController();
    const first = window.setTimeout(() => void refresh(controller.signal), 0);
    return () => {
      controller.abort();
      window.clearTimeout(first);
    };
  }, [refresh]);
  useVisibleRefresh(refresh, phase !== "connected" && !signedOut, 2_000);

  useEffect(() => {
    phaseChanged(phase);
    if (phase === "connected") settled();
    // The parent passes new functions on every render; only a new phase is news.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  const readQr = phase === "link" && method === "qr" && !signedOut;
  useEffect(() => {
    if (!readQr) return;
    const controller = new AbortController();
    let timer = 0;
    const read = async () => {
      let next = 5_000;
      try {
        const response = await fetch(`${base}/auth/qr`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 401) setSignedOut(true);
        if (!response.ok) throw operatorLocalFailure(await apiError(response));
        const current = (await response.json()) as Qr;
        if (controller.signal.aborted) return;
        setQr(current);
        setClock(Date.now());
        if (qrIsCurrent(current, Date.now()))
          next = Math.max(
            1_000,
            new Date(current.expiresAt!).getTime() - Date.now() + 750,
          );
      } catch {
        // A code that is still valid stays on screen; the next read replaces it.
        if (controller.signal.aborted) return;
      }
      timer = window.setTimeout(() => void read(), next);
    };
    timer = window.setTimeout(() => void read(), 0);
    const tick = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.clearInterval(tick);
    };
  }, [base, readQr]);

  const qrReady = qrIsCurrent(qr, clock);
  const seconds = qrReady
    ? Math.max(
        0,
        Math.ceil((new Date(qr!.expiresAt!).getTime() - clock) / 1_000),
      )
    : 0;
  return (
    <div className={styles.link}>
      {error ? (
        <div className={styles.problem} role="alert">
          <p>{error}</p>
          {signedOut ? (
            <a
              className="button small"
              href={`/auth/login?return_to=${encodeURIComponent(`/app?view=connections&connection=${encodeURIComponent(id)}`)}`}
            >
              {t("channels.link.signIn")}
            </a>
          ) : null}
        </div>
      ) : null}
      {signedOut ? null : phase === "connected" ? (
        <div className={styles.outcome} role="status">
          <IconTile filled hue="teal" icon="check" />
          <h3>{t("channels.link.connected")}</h3>
        </div>
      ) : phase === "help" ? (
        <div className={styles.outcome} role="status">
          <IconTile filled hue="amber" icon="info" />
          <h3>{t("channels.link.help")}</h3>
          {isDuplicateIdentityRejection(detail?.action_reason) ? (
            <p>{t("tenant.connection.guidance.duplicateRemoved.body")}</p>
          ) : null}
        </div>
      ) : phase !== "link" ? (
        <div className={styles.outcome} role="status">
          <span className="wx-spinner" aria-hidden="true" />
          <h3>
            {t(
              phase === "connecting"
                ? "channels.link.connecting"
                : "channels.link.preparing",
            )}
          </h3>
        </div>
      ) : (
        <>
          {method === "qr" ? (
            <>
              <p className={styles.path}>{t("channels.link.qrPath")}</p>
              <div className={styles.qr} aria-busy={!qrReady || undefined}>
                {qrReady ? (
                  // A validated, no-store PNG data URL is the only image shape accepted by the API.
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={qr!.imageDataUrl!}
                    alt={t("channels.link.qrLabel")}
                  />
                ) : (
                  <span role="status">{t("channels.link.newCode")}</span>
                )}
              </div>
              <small className={styles.timer}>
                {qrReady
                  ? t("channels.link.validFor", {
                      time: `${formatNumber(Math.floor(seconds / 60), locale)}:${formatNumber(seconds % 60, locale, { minimumIntegerDigits: 2 })}`,
                    })
                  : null}
              </small>
            </>
          ) : (
            <PairingCode
              base={base}
              codeShown={codeShown}
              mutationHeaders={mutationHeaders}
              settled={settled}
            />
          )}
          <button
            className={styles.switch}
            type="button"
            onClick={() => setMethod(method === "qr" ? "code" : "qr")}
          >
            {t(
              method === "qr" ? "channels.link.useCode" : "channels.link.useQr",
            )}
          </button>
        </>
      )}
    </div>
  );
}

function PairingCode({
  base,
  codeShown,
  mutationHeaders,
  settled,
}: {
  base: string;
  codeShown: (shown: boolean) => void;
  mutationHeaders: Record<string, string>;
  settled: () => void;
}) {
  const { t } = useI18n();
  const [phone, setPhone] = useState("");
  const [code, setCode] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const result = useRef<HTMLDivElement>(null);
  // The same number keeps its key until it is answered, so a retry never asks WhatsApp twice.
  const request = useRef<{ phoneNumber: string; key: string } | null>(null);
  useEffect(() => {
    if (code) result.current?.focus();
    codeShown(Boolean(code));
    return () => codeShown(false);
  }, [code, codeShown]);

  const ask = async () => {
    const phoneNumber = phone.trim();
    if (!/^\+[1-9]\d{5,19}$/u.test(phoneNumber.replace(/[\s()-]/gu, ""))) {
      setError(t("channels.link.phoneInvalid"));
      input.current?.focus();
      return;
    }
    if (request.current?.phoneNumber !== phoneNumber)
      request.current = { phoneNumber, key: crypto.randomUUID() };
    setPending(true);
    setError(null);
    try {
      const response = await fetch(`${base}/auth/pairing-code`, {
        method: "POST",
        headers: { ...mutationHeaders, "idempotency-key": request.current.key },
        body: JSON.stringify({ phoneNumber }),
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const answer = (await response.json()) as { code: string };
      request.current = null;
      setCode(answer.code);
      settled();
    } catch (failure) {
      setError(operatorFailureMessage(failure, t("channels.link.codeError")));
    } finally {
      setPending(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code!);
      setCopied(true);
      setError(null);
    } catch {
      setError(t("channels.link.copyError"));
    }
  };

  const failure = error ? (
    <small id="connect-phone-error" className="field-error" role="alert">
      {error}
    </small>
  ) : null;
  if (code)
    return (
      <div
        className={styles.code}
        ref={result}
        role="group"
        aria-label={t("channels.link.codeLabel")}
        tabIndex={-1}
      >
        <p className={styles.path}>{t("channels.link.codePath")}</p>
        <code className={styles.tiles} dir="ltr">
          <span className="sr-only">{code}</span>
          {Array.from(code, (character, index) => (
            <span
              aria-hidden="true"
              data-dash={character === "-" || undefined}
              key={index}
            >
              {character}
            </span>
          ))}
        </code>
        <button
          className="button primary"
          type="button"
          onClick={() => void copy()}
        >
          <MarketingIcon name={copied ? "check" : "copy"} />
          <span aria-live="polite">
            {t(copied ? "channels.link.copied" : "channels.link.copy")}
          </span>
        </button>
        {failure}
        <button
          className={styles.switch}
          type="button"
          onClick={() => {
            setCode(null);
            setCopied(false);
          }}
        >
          {t("channels.link.anotherCode")}
        </button>
      </div>
    );
  return (
    <form
      className={styles.code}
      onSubmit={(event) => {
        event.preventDefault();
        void ask();
      }}
    >
      <label>
        {t("channels.link.phone")}
        <input
          ref={input}
          aria-describedby={error ? "connect-phone-error" : undefined}
          aria-invalid={Boolean(error) || undefined}
          autoComplete="tel"
          dir="ltr"
          disabled={pending}
          inputMode="tel"
          placeholder={t("channels.link.phoneExample")}
          type="tel"
          value={phone}
          onChange={(event) => {
            setPhone(event.target.value);
            setError(null);
          }}
        />
      </label>
      {failure}
      <button className="button primary" type="submit" disabled={pending}>
        {t(pending ? "channels.link.gettingCode" : "channels.link.getCode")}
      </button>
    </form>
  );
}
