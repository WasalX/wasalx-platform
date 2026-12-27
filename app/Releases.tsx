"use client";

import { useCallback, useEffect, useState } from "react";
import type { ProductRelease } from "../packages/core/src/product-release.ts";
import { formatDateTime } from "../lib/i18n/format.ts";
import { isAbortError } from "../lib/bot-conversations";
import { Card, EmptyNote, Tag } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import { ListPagingControl, useListPaging } from "./list-paging";
import { RELEASE_KIND_HUES } from "./release-kinds";
import styles from "./Releases.module.css";

/** What changed in each version, newest first. Operators write it once for every workspace. */
export function Releases() {
  const { locale, t } = useI18n();
  const failure = t("releases.loadFailed");
  const pages = useListPaging<ProductRelease>("/api/releases", failure);
  const { read, replace } = pages;
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const page = await read(signal);
        if (signal?.aborted) return;
        replace(page);
        setState("ready");
      } catch (error) {
        if (!signal?.aborted && !isAbortError(error)) setState("failed");
      }
    },
    [read, replace],
  );
  useEffect(() => {
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load(controller.signal);
    });
    return () => controller.abort();
  }, [load]);

  if (state === "loading")
    return (
      <p className={styles.loading} role="status">
        {t("releases.loading")}
      </p>
    );
  if (state === "failed")
    return (
      <Card>
        <div role="alert">
          <EmptyNote
            icon="alert"
            title={failure}
            action={
              <Button
                onClick={() => {
                  setState("loading");
                  void load();
                }}
              >
                {t("common.actions.retry")}
              </Button>
            }
          />
        </div>
      </Card>
    );
  if (!pages.items.length)
    return (
      <Card>
        <EmptyNote icon="bell" title={t("releases.empty")} />
      </Card>
    );
  return (
    <div className={styles.releases}>
      {pages.items.map((release) => (
        <Card
          key={release.id}
          as="article"
          aria-labelledby={`release-${release.id}`}
        >
          <h2 id={`release-${release.id}`} className={styles.title}>
            <bdi>{release.title[locale]}</bdi>
          </h2>
          <p className={styles.version}>
            <span>{t("releases.version", { number: release.number })}</span>
            <time dateTime={release.releasedOn}>
              {formatDateTime(`${release.releasedOn}T00:00:00Z`, locale, {
                dateStyle: "long",
                timeZone: "UTC",
              })}
            </time>
          </p>
          <ul className={styles.notes}>
            {release.notes.map((note, index) => (
              <li key={index}>
                <Tag hue={RELEASE_KIND_HUES[note.kind]}>
                  {t(`releases.kind.${note.kind}`)}
                </Tag>
                <p dir="auto">{note[locale]}</p>
              </li>
            ))}
          </ul>
        </Card>
      ))}
      <ListPagingControl
        cursor={pages.cursor}
        loadingMore={pages.loadingMore}
        moreError={pages.moreError}
        onLoad={() =>
          void pages.loadMore(
            () => undefined,
            () => setState("failed"),
          )
        }
      />
    </div>
  );
}
