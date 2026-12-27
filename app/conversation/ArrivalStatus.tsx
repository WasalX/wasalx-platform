"use client";

import { useState } from "react";
import { formatNumber } from "../../lib/i18n/format";
import { useI18n } from "../I18nProvider";
import { arrivedSince, type Arrival } from "./piece-logic";

/** Tells people who cannot see the history that messages came in. Oldest first. */
export function ArrivalStatus({ messages }: { messages: readonly Arrival[] }) {
  const { locale, t } = useI18n();
  const newest = messages.at(-1)?.id;
  const [known, setKnown] = useState({ newest, count: 0 });
  if (newest !== known.newest)
    setKnown({ newest, count: arrivedSince(messages, known.newest) });
  return (
    <p className="wx-visually-hidden" role="status">
      {known.count ? (
        // A new element each time, so the same words are read again.
        <span key={known.newest}>
          {t("conversation.newMessages", {
            count: formatNumber(known.count, locale),
          })}
        </span>
      ) : null}
    </p>
  );
}
