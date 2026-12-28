"use client";
import { busyButton } from "./design-system/primitives";

/* Additive ticket controls; all authorization and durable mutation handling stay in Inbox. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AttachmentFilePicker } from "./AttachmentFilePicker";
import { formatBytes, formatNumber } from "../lib/i18n/format";
import { IconButton } from "./design-system/kit";
import { useI18n } from "./I18nProvider";
import { MarketingIcon } from "./MarketingIcon";
import "./TicketInbox.css";

import type {
  InboxUpload as TicketUpload,
  InboxUploadConstraints as UploadConstraints,
  InboxArticleContent as FullArticlePage,
  InboxCompletenessContract as TicketCompletenessContract,
} from "../lib/inbox-contract";

export function filesFitTicketPolicy(
  existing: TicketUpload[],
  files: File[],
  limits: UploadConstraints,
) {
  return (
    existing.length + files.length <= limits.maximum_files &&
    existing.reduce((sum, item) => sum + item.bytes, 0) +
      files.reduce((sum, item) => sum + item.size, 0) <=
      limits.maximum_total_bytes &&
    files.every(
      (file) =>
        file.size <= limits.maximum_file_bytes &&
        (limits.accepted === null ||
          limits.accepted.some(
            (rule) =>
              rule.mime_type === file.type && file.size <= rule.maximum_bytes,
          )),
    )
  );
}
export function validTicketArticlePage(
  page: FullArticlePage,
  articleId: string,
  offset: number,
  total: number,
  sha256: string,
) {
  const end = offset + Array.from(page.body).length;
  return (
    page.article_id === articleId &&
    page.total_characters === total &&
    page.body_sha256 === sha256 &&
    /^[a-f0-9]{64}$/u.test(sha256) &&
    end <= total &&
    Array.from(page.body).length <= 50_000 &&
    (page.next_offset === null
      ? end === total
      : page.next_offset === end && end > offset)
  );
}

// Reuse this same picker inside the existing reply composer and the create form.
// Main's binary helper serializes single-file staging and retains each acknowledged item.
export function TicketAttachmentPicker({
  id,
  files,
  limits,
  disabled,
  upload,
  remove,
}: {
  id: string;
  files: TicketUpload[];
  limits: UploadConstraints | null;
  disabled: boolean;
  upload: (files: File[]) => Promise<void>;
  remove: (file: TicketUpload) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const mounted = useRef(true),
    working = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = async (work: () => Promise<void>) => {
    if (working.current || disabled) return;
    working.current = true;
    setPending(true);
    setError(null);
    try {
      await work();
    } catch {
      if (mounted.current) setError(t("ticketExtras.attachmentFailed"));
    } finally {
      working.current = false;
      if (mounted.current) setPending(false);
    }
  };
  return (
    <div className="wx-ticket-attachments">
      {limits && (limits.accepted === null || limits.accepted.length) ? (
        <AttachmentFilePicker
          id={id}
          disabled={disabled || pending}
          empty={!files.length && !pending}
          accept={limits.accepted?.map((rule) => rule.mime_type).join(",")}
          onSelect={(selected) => {
            if (!filesFitTicketPolicy(files, selected, limits)) {
              setError(t("ticketExtras.filesRejected"));
              return;
            }
            void run(() => upload(selected));
          }}
        />
      ) : (
        <p>{t("ticketExtras.attachmentsUnavailable")}</p>
      )}
      {files.length ? (
        <ul>
          {files.map((file) => (
            <li key={file.id}>
              <bdi>{file.name}</bdi>
              <span>
                {formatNumber(file.bytes, locale)} {t("ticketExtras.bytes")}
              </span>
              <button
                type="button"
                className="wx-button wx-button-secondary"
                disabled={disabled || pending}
                onClick={() => void run(() => remove(file))}
              >
                {t("ticketExtras.removeFile", { filename: file.name })}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {pending ? <p role="status">{t("ticketExtras.staging")}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

/** Attach as one icon button in the reply field. The Inbox checks the limits and stages the files. */
export function TicketAttachButton({
  id,
  limits,
  disabled,
  onSelect,
}: {
  id: string;
  limits: UploadConstraints;
  disabled: boolean;
  onSelect: (files: File[]) => void;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  if (limits.accepted !== null && !limits.accepted.length) return null;
  return (
    <>
      <input
        accept={limits.accepted?.map((rule) => rule.mime_type).join(",")}
        disabled={disabled}
        hidden
        id={id}
        multiple
        onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          if (files.length) onSelect(files);
        }}
        ref={input}
        type="file"
      />
      <IconButton
        disabled={disabled}
        icon="clip"
        label={t("conversation.attach")}
        onClick={() => input.current?.click()}
      />
    </>
  );
}

/** The staged files above the reply field, with their limits error and progress. */
export function TicketFileList({
  files,
  disabled,
  pending,
  error,
  onRemove,
}: {
  files: TicketUpload[];
  disabled: boolean;
  pending: boolean;
  error: string | null;
  onRemove: (file: TicketUpload) => void;
}) {
  const { t, locale } = useI18n();
  if (!files.length && !pending && !error) return null;
  return (
    <div className="wx-ticket-files">
      {files.length ? (
        <ul>
          {files.map((file) => (
            <li key={file.id}>
              <MarketingIcon name="file" />
              <bdi dir="auto">{file.name}</bdi>
              <small>{formatBytes(file.bytes, locale)}</small>
              <IconButton
                disabled={disabled}
                icon="close"
                label={t("ticketExtras.removeFile", { filename: file.name })}
                onClick={() => onRemove(file)}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {pending ? <p role="status">{t("ticketExtras.staging")}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}

export function FullTicketArticle({
  ticketId,
  articleId,
  body,
  bodySha256,
  complete,
  totalCharacters,
  scope,
  read,
}: {
  ticketId: string;
  articleId: string;
  body: string;
  bodySha256: string;
  complete: boolean;
  totalCharacters: number;
  scope: string;
  read: (
    input: TicketCompletenessContract["ARTICLE_CONTENT"]["input"],
    signal: AbortSignal,
  ) => Promise<FullArticlePage>;
}) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState<{
    key: string;
    body: string;
    next: number | null;
    total: number;
  } | null>(null);
  const [pending, setPending] = useState(false),
    [error, setError] = useState<string | null>(null);
  const key = `${scope}:${ticketId}:${articleId}:${bodySha256}:${complete}`;
  const active = useRef(key);
  useLayoutEffect(() => {
    active.current = key;
  }, [key]);
  const request = useRef<AbortController | null>(null),
    working = useRef(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      setPending(false);
      setError(null);
    }, 0);
    return () => {
      clearTimeout(timer);
      request.current?.abort();
      working.current = false;
    };
  }, [key]);
  const value =
    expanded?.key === key
      ? expanded
      : {
          key,
          body,
          next: complete ? null : Array.from(body).length,
          total: totalCharacters,
        };
  const more = async () => {
    if (working.current || value.next === null) return;
    working.current = true;
    setPending(true);
    setError(null);
    const controller = new AbortController();
    request.current = controller;
    try {
      const page = await read(
        {
          ticket_id: ticketId,
          article_id: articleId,
          offset: value.next,
          limit: 50_000,
          expected_sha256: bodySha256,
        },
        controller.signal,
      );
      if (controller.signal.aborted || active.current !== key) return;
      if (
        !validTicketArticlePage(
          page,
          articleId,
          value.next,
          value.total,
          bodySha256,
        )
      )
        throw new Error();
      setExpanded({
        key,
        body: value.body + page.body,
        next: page.next_offset,
        total: page.total_characters,
      });
    } catch {
      if (!controller.signal.aborted && active.current === key)
        setError(t("ticketExtras.articleFailed"));
    } finally {
      if (!controller.signal.aborted && active.current === key) {
        working.current = false;
        setPending(false);
      }
    }
  };
  return (
    <div className="wx-ticket-full-article">
      {value.body ? <p dir="auto">{value.body}</p> : null}
      {value.next !== null ? (
        <>
          <p>
            {t("ticketExtras.articleProgress", {
              shown: formatNumber(Array.from(value.body).length, locale),
              total: formatNumber(value.total, locale),
            })}
          </p>
          <button
            type="button"
            className="wx-button wx-button-secondary"
            disabled={pending}
            {...busyButton(pending)}
            onClick={() => void more()}
          >
            {t(pending ? "ticketExtras.loading" : "ticketExtras.readMore")}
          </button>
        </>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </div>
  );
}
