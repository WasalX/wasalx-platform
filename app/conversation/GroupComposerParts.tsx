"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  formatBytes,
  formatInitials,
  formatNumber,
} from "../../lib/i18n/format";
import type { Locale } from "../../lib/i18n/locales";
import { Avatar, IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import type {
  GroupMessage,
  GroupParticipant,
  GroupUpload,
} from "./group-types";

const MENTION_TOKEN = /^[0-9]{1,24}$/u;

/** What travels with the message: the quoted message, the mentioned people and the files. */
export function GroupComposerContext({
  quote,
  quoteCase,
  mentions,
  files,
  disabled,
  onDropQuote,
  onDropMention,
  onDropFile,
}: {
  quote: GroupMessage | null;
  quoteCase: string | null;
  mentions: readonly GroupParticipant[];
  files: readonly GroupUpload[];
  disabled: boolean;
  onDropQuote: () => void;
  onDropMention: (person: GroupParticipant) => void;
  onDropFile: (file: GroupUpload) => void;
}) {
  const { t, locale } = useI18n();
  if (!quote && !mentions.length && !files.length) return null;
  return (
    <div className="wx-group-context">
      {quote ? (
        <div className="wx-group-quote">
          <MarketingIcon name="reply" />
          <p>
            <b>
              <bdi>
                {quote.participant_name ||
                  quote.sender_phone ||
                  t(quote.from_me ? "groups.yourTeam" : "groups.participant")}
              </bdi>
            </b>{" "}
            <span dir="auto">
              {quote.message_text || t("groups.attachment")}
            </span>
          </p>
          {quoteCase ? <bdi dir="ltr">#{quoteCase}</bdi> : null}
          <IconButton
            icon="close"
            label={t("groups.cancelQuote")}
            disabled={disabled}
            onClick={onDropQuote}
          />
        </div>
      ) : null}
      {mentions.length || files.length ? (
        <ul>
          {mentions.map((person) => (
            <li key={person.id}>
              <MarketingIcon name="at" />
              <bdi>{person.name}</bdi>
              <IconButton
                icon="close"
                label={t("groups.removeMention", { name: person.name })}
                disabled={disabled}
                onClick={() => onDropMention(person)}
              />
            </li>
          ))}
          {files.map((file) => (
            <li key={file.id}>
              <MarketingIcon name="clip" />
              <bdi>{file.filename}</bdi>
              {file.size ? (
                <small>{formatBytes(file.size, locale)}</small>
              ) : null}
              <IconButton
                icon="close"
                label={t("groups.removeAttachment", {
                  filename: file.filename,
                })}
                disabled={disabled}
                onClick={() => onDropFile(file)}
              />
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export const mentionUsable = (
  person: GroupParticipant,
  chosen: readonly GroupParticipant[],
  textLength: number,
) =>
  MENTION_TOKEN.test(person.mention_token) &&
  chosen.length < 20 &&
  textLength + person.mention_token.length + 3 <= 4096 &&
  !chosen.some((item) => item.id === person.id);

/** Opens while an @ is typed. The text field keeps the focus; arrows move, Enter picks. */
export function GroupMentionList({
  id,
  people,
  loading,
  index,
  usable,
  onPick,
}: {
  id: string;
  people: readonly GroupParticipant[];
  loading: boolean;
  index: number;
  usable: (person: GroupParticipant) => boolean;
  onPick: (person: GroupParticipant) => void;
}) {
  const { t, locale } = useI18n();
  const current = useRef<HTMLLIElement>(null);
  useEffect(() => {
    current.current?.scrollIntoView({ block: "nearest" });
  }, [index, people]);
  if (!people.length)
    return (
      <p className="wx-group-mentions wx-group-meta" role="status">
        {t(loading ? "groups.loading" : "groups.noParticipants")}
      </p>
    );
  return (
    <ul
      id={id}
      role="listbox"
      className="wx-group-mentions"
      aria-label={t("groups.participants")}
    >
      {people.map((person, position) => (
        // The text field owns the keyboard; see onKeyDownCapture on the composer.
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events
        <li
          key={`${person.id}:${person.name}`}
          id={`${id}-${position}`}
          ref={position === index ? current : undefined}
          role="option"
          aria-selected={position === index}
          aria-disabled={!usable(person) || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            if (usable(person)) onPick(person);
          }}
        >
          <Avatar
            initials={formatInitials(person.name, locale)}
            name={person.name}
            size="small"
          />
          <bdi>{person.name}</bdi>
          {person.phone && person.phone !== person.name ? (
            <small>
              <bdi dir="ltr">{person.phone}</bdi>
            </small>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function recordingTime(seconds: number, locale: Locale) {
  return `${formatNumber(Math.floor(seconds / 60), locale)}:${formatNumber(
    seconds % 60,
    locale,
    { minimumIntegerDigits: 2 },
  )}`;
}

/** Replaces the text field. The time is measured; there is no sound level to show. */
export function GroupRecording({
  onDiscard,
  onSend,
}: {
  onDiscard: () => void;
  onSend: () => void;
}) {
  const { t, locale } = useI18n();
  const [seconds, setSeconds] = useState(0);
  const send = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const started = Date.now();
    send.current?.focus();
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      250,
    );
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="wx-group-recording">
      <IconButton
        className="wx-group-discard"
        icon="trash"
        label={t("groups.discardVoice")}
        onClick={onDiscard}
      />
      <i aria-hidden="true" />
      <span className="wx-visually-hidden" role="status">
        {t("groups.recording")}
      </span>
      <time role="timer" aria-live="off">
        {recordingTime(seconds, locale)}
      </time>
      <small>{t("groupChat.recordingLimit")}</small>
      <button
        ref={send}
        type="button"
        className="wx-button wx-button-primary"
        onClick={onSend}
      >
        {t("groupChat.sendVoice")}
        <MarketingIcon name="send" />
      </button>
    </div>
  );
}

/** Attach and mention; the shared composer lays them out for desktop and phone. */
export function GroupComposerTools({
  accept,
  disabled,
  onFiles,
  onMention,
  children,
}: {
  accept: readonly string[];
  disabled: boolean;
  onFiles: (files: File[]) => void;
  onMention: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      {accept.length ? (
        <>
          <input
            ref={input}
            id="wx-group-files"
            type="file"
            hidden
            multiple
            disabled={disabled}
            accept={accept.join(",")}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              if (files.length) onFiles(files);
            }}
          />
          <IconButton
            icon="clip"
            label={t("attachments.choose")}
            disabled={disabled}
            onClick={() => input.current?.click()}
          />
        </>
      ) : null}
      {children}
      <IconButton
        icon="at"
        label={t("groups.mention")}
        disabled={disabled}
        onClick={onMention}
      />
    </>
  );
}
