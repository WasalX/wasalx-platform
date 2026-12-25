"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApprovedTemplate,
  StartConversationOptions,
} from "../lib/start-conversation-contract";
import { templateLabel } from "./conversation/template-send";
import { EmptyNote, Tag } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import { formatList } from "../lib/i18n/format";
import styles from "./MetaTemplateList.module.css";

type Loaded = { templates: ApprovedTemplate[] } | "unavailable";

/** One row per template name; its languages open together. */
export function groupTemplates(templates: ApprovedTemplate[], query: string) {
  const groups = new Map<string, ApprovedTemplate[]>();
  for (const template of templates)
    groups.set(template.name, [...(groups.get(template.name) ?? []), template]);
  const wanted = query.trim().toLocaleLowerCase();
  return [...groups]
    .map(([name, versions]) => ({ name, versions }))
    .filter(
      ({ name, versions }) =>
        !wanted ||
        name.toLocaleLowerCase().includes(wanted) ||
        name.replaceAll("_", " ").toLocaleLowerCase().includes(wanted) ||
        versions.some((item) => item.body.toLocaleLowerCase().includes(wanted)),
    );
}

/** The approved templates of one official number, read from the same list a new conversation uses. */
export function MetaTemplateList({
  connectionId,
  mutationHeaders,
}: {
  connectionId: string;
  mutationHeaders: Record<string, string>;
}) {
  const { t, locale } = useI18n();
  const [loaded, setLoaded] = useState<Loaded | null>(null),
    [query, setQuery] = useState("");
  const headers = useRef(mutationHeaders),
    active = useRef<AbortController | null>(null);
  useEffect(() => {
    headers.current = mutationHeaders;
  }, [mutationHeaders]);
  const load = useCallback(async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    let next: Loaded = "unavailable";
    try {
      const response = await fetch("/api/inbox", {
        method: "POST",
        cache: "no-store",
        headers: { ...headers.current, "content-type": "application/json" },
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(20_000),
        ]),
        body: JSON.stringify({
          operation: "CONVERSATION_START_OPTIONS",
          input: { connection_id: connectionId },
        }),
      });
      if (response.ok) {
        const value = (await response.json()) as StartConversationOptions;
        // Never show another number's templates as this number's.
        if (
          value.connection_id === connectionId &&
          value.templates_state === "READY" &&
          Array.isArray(value.templates)
        )
          next = { templates: value.templates };
      }
    } catch {
      // Shown as unavailable below.
    }
    if (!controller.signal.aborted) setLoaded(next);
  }, [connectionId]);
  useEffect(() => {
    void Promise.resolve().then(load);
    return () => active.current?.abort();
  }, [load]);

  if (loaded === null)
    return (
      <p className={styles.message} role="status">
        {t("officialAdmin.templates.loading")}
      </p>
    );
  if (loaded === "unavailable")
    return (
      <div className={styles.message}>
        <p role="status">{t("officialAdmin.templates.unavailable")}</p>
        <button
          type="button"
          className="button small secondary"
          onClick={() => {
            setLoaded(null);
            void load();
          }}
        >
          {t("common.actions.retry")}
        </button>
      </div>
    );
  if (!loaded.templates.length)
    return (
      <EmptyNote icon="message" title={t("officialAdmin.templates.empty")} />
    );
  const languages = new Intl.DisplayNames([locale], { type: "language" });
  // "English", or "American English" when the same name also exists in another English.
  const languageName = (code: string, versions: ApprovedTemplate[]) => {
    const base = code.split(/[_-]/u)[0]!;
    const shared = versions.some(
      (item) =>
        item.language !== code && item.language.split(/[_-]/u)[0] === base,
    );
    try {
      return languages.of(shared ? code.replaceAll("_", "-") : base) ?? code;
    } catch {
      return code;
    }
  };
  const groups = groupTemplates(loaded.templates, query);
  return (
    <>
      <div className={styles.tools}>
        <label className={styles.search}>
          <MarketingIcon name="search" />
          <input
            type="search"
            aria-label={t("officialAdmin.templates.search")}
            placeholder={t("officialAdmin.templates.search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
      </div>
      {groups.length ? (
        <ul
          className={styles.list}
          aria-label={t("officialAdmin.templates.list")}
        >
          {groups.map(({ name, versions }) => (
            <li key={name}>
              <details className={styles.item}>
                <summary>
                  <b>
                    <bdi>{templateLabel(name)}</bdi>
                  </b>
                  <span className={styles.languages}>
                    {formatList(
                      versions.map((item) =>
                        languageName(item.language, versions),
                      ),
                      locale,
                    )}
                  </span>
                  <Tag filled hue="teal" icon="check">
                    {t("officialAdmin.templates.approved")}
                  </Tag>
                </summary>
                <div className={styles.previews}>
                  {versions.map((item) => (
                    <figure key={item.id}>
                      <figcaption>
                        {languageName(item.language, versions)}
                      </figcaption>
                      <div className={styles.bubble} dir="auto">
                        <TemplateBody text={item.body} />
                      </div>
                    </figure>
                  ))}
                </div>
              </details>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.message} role="status">
          {t("officialAdmin.templates.noMatch")}
        </p>
      )}
      <p className={styles.foot}>{t("officialAdmin.templates.source")}</p>
    </>
  );
}

/** The approved text with its {{1}} blanks marked. */
function TemplateBody({ text }: { text: string }) {
  return text
    .split(/(\{\{\d+\}\})/u)
    .map((part, index) =>
      /^\{\{\d+\}\}$/u.test(part) ? <mark key={index}>{part}</mark> : part,
    );
}
