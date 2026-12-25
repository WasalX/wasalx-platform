"use client";

import { useEffect, useRef, useState } from "react";
import type { InboxArticle } from "../../lib/inbox-contract";
import { formatBytes } from "../../lib/i18n/format";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import styles from "./Conversation.module.css";

type Attachment = InboxArticle["attachments"][number];
const PREVIEW_BYTES = 8_000_000;
const IMAGE = /^image\/(?:avif|gif|jpeg|png|webp)$/u;
const AUDIO = /^audio\/[a-z0-9.+-]+/u;

/** Files of one message. Photos show themselves and voice notes play here; everything can be downloaded. */
export function ThreadAttachments({
  attachments,
  load,
  onDownload,
}: {
  attachments: readonly Attachment[];
  load: (file: Attachment, signal?: AbortSignal) => Promise<Blob>;
  onDownload: (file: Attachment) => void;
}) {
  return (
    <ul className={styles.files}>
      {attachments.map((file) => {
        const type = file.mime_type ?? "";
        const small = file.size <= PREVIEW_BYTES;
        return (
          <li key={file.id}>
            {small && IMAGE.test(type) ? (
              <Photo file={file} load={load} onDownload={onDownload} />
            ) : small && AUDIO.test(type) ? (
              <VoiceMessage file={file} load={load} onDownload={onDownload} />
            ) : (
              <FileButton file={file} onDownload={onDownload} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

function FileButton({
  file,
  onDownload,
}: {
  file: Attachment;
  onDownload: (file: Attachment) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <button
      aria-label={t("inbox.download", { filename: file.filename })}
      className={styles.file}
      onClick={() => onDownload(file)}
      type="button"
    >
      <MarketingIcon name="file" />
      <bdi dir="auto">{file.filename}</bdi>
      <small>{formatBytes(file.size, locale)}</small>
    </button>
  );
}

function Photo({
  file,
  load,
  onDownload,
}: {
  file: Attachment;
  load: (file: Attachment, signal?: AbortSignal) => Promise<Blob>;
  onDownload: (file: Attachment) => void;
}) {
  const { t } = useI18n();
  const box = useRef<HTMLButtonElement>(null);
  const loader = useRef(load);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    loader.current = load;
  }, [load]);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const controller = new AbortController();
    let created: string | null = null;
    // Photos load only when they come near the screen.
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        void loader.current(file, controller.signal).then(
          (blob) => {
            if (controller.signal.aborted) return;
            created = URL.createObjectURL(blob);
            setUrl(created);
          },
          () => {
            if (!controller.signal.aborted) setFailed(true);
          },
        );
      },
      { rootMargin: "400px" },
    );
    observer.observe(element);
    return () => {
      controller.abort();
      observer.disconnect();
      if (created) URL.revokeObjectURL(created);
    };
  }, [file]);
  if (failed) return <FileButton file={file} onDownload={onDownload} />;
  return (
    <button
      aria-busy={!url}
      aria-label={t("inbox.download", { filename: file.filename })}
      className={styles.photo}
      onClick={() => onDownload(file)}
      ref={box}
      type="button"
    >
      {url ? (
        // eslint-disable-next-line @next/next/no-img-element -- A private blob cannot pass through the image optimizer.
        <img alt="" onError={() => setFailed(true)} src={url} />
      ) : null}
    </button>
  );
}

function VoiceMessage({
  file,
  load,
  onDownload,
}: {
  file: Attachment;
  load: (file: Attachment, signal?: AbortSignal) => Promise<Blob>;
  onDownload: (file: Attachment) => void;
}) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);
  if (state === "failed")
    return <FileButton file={file} onDownload={onDownload} />;
  if (url)
    return (
      // eslint-disable-next-line jsx-a11y/media-has-caption -- A customer's voice note has no captions.
      <audio
        aria-label={t("conversation.voiceNote")}
        autoPlay
        className={styles.audio}
        controls
        onError={() => setState("failed")}
        src={url}
      />
    );
  return (
    <button
      className={styles.file}
      disabled={state === "loading"}
      onClick={() => {
        setState("loading");
        void load(file).then(
          (blob) => {
            if (mounted.current) setUrl(URL.createObjectURL(blob));
          },
          () => {
            if (mounted.current) setState("failed");
          },
        );
      }}
      type="button"
    >
      <MarketingIcon name="play" />
      {t("conversation.playVoice")}
    </button>
  );
}
