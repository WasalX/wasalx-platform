"use client";

import { useEffect, useState } from "react";
import { useI18n } from "./I18nProvider";
import { Button } from "./design-system/primitives";
import type { StatusNotice } from "../packages/core/src/platform-status.ts";
import styles from "./Home.module.css";

export function statusAcknowledgementHeaders(csrfToken?: string): HeadersInit {
  return {
    "content-type": "application/json",
    ...(csrfToken ? { "x-wasalx-csrf": csrfToken } : {}),
  };
}

export function PlatformNoticeBanner({ csrfToken }: { csrfToken?: string }) {
  const { locale } = useI18n();
  const [notices, setNotices] = useState<StatusNotice[]>([]);
  useEffect(() => {
    void fetch("/api/status", { cache: "no-store" })
      .then((response) => (response.ok ? response.json() : null))
      .then((value: unknown) => {
        const result = value as { items?: StatusNotice[] } | null;
        if (result?.items) setNotices(result.items);
      })
      .catch(() => undefined);
  }, []);
  if (!notices.length) return null;
  const notice = notices[0]!;
  const text = notice.title[locale];
  return (
    <section className={styles.platformNotice} role="status" aria-label={text}>
      <span>
        <b>{text}</b>
        <small>{notice.body[locale]}</small>
      </span>
      {notice.acknowledgementRequired && !notice.acknowledgedAt ? (
        <Button
          onClick={() => {
            void fetch("/api/status", {
              method: "POST",
              headers: statusAcknowledgementHeaders(csrfToken),
              body: JSON.stringify({ id: notice.id }),
              cache: "no-store",
            }).then((response) => {
              if (response.ok)
                setNotices((current) =>
                  current.filter((item) => item.id !== notice.id),
                );
            });
          }}
        >
          {locale === "ar" ? "تم" : "Acknowledge"}
        </Button>
      ) : null}
    </section>
  );
}
