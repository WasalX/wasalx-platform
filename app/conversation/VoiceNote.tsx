"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { InboxUploadConstraints } from "../../lib/inbox-contract";
import { Button } from "../design-system/primitives";
import { IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import styles from "./Conversation.module.css";

const TYPES = [
  "audio/ogg;codecs=opus",
  "audio/mp4",
  "audio/webm;codecs=opus",
] as const;
const BARS = 28;
const MAX_SECONDS = 300;
const EXTENSIONS: Record<string, string> = {
  "audio/ogg": "ogg",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
};

/** False when the browser cannot record or the site's own headers switch the microphone off. */
export function canRecord() {
  if (typeof MediaRecorder === "undefined") return false;
  if (!navigator.mediaDevices?.getUserMedia) return false;
  const policy = (
    document as { featurePolicy?: { allowsFeature(name: string): boolean } }
  ).featurePolicy;
  return !policy || policy.allowsFeature("microphone");
}

/** A recording format that this browser makes and this conversation accepts. */
export function voiceNoteType(limits: InboxUploadConstraints) {
  if (!canRecord()) return null;
  return (
    TYPES.find((type) => {
      const base = type.split(";")[0]!;
      return (
        MediaRecorder.isTypeSupported(type) &&
        (limits.accepted === null ||
          limits.accepted.some((rule) => rule.mime_type === base))
      );
    }) ?? null
  );
}

/** Replaces the text field while recording. Nothing is kept until the person presses Send. */
export function VoiceNote({
  type,
  onCancel,
  onSend,
  onUnavailable,
}: {
  type: string;
  onCancel: () => void;
  onSend: (file: File) => void;
  onUnavailable: () => void;
}) {
  const { t } = useI18n();
  const [seconds, setSeconds] = useState(0);
  const [levels, setLevels] = useState<number[]>([]);
  const [recording, setRecording] = useState(false);
  const recorder = useRef<MediaRecorder | null>(null);
  const keep = useRef(false);
  const callbacks = useRef({ onSend, onUnavailable });
  useEffect(() => {
    callbacks.current = { onSend, onUnavailable };
  }, [onSend, onUnavailable]);

  const finish = useCallback(() => {
    const media = recorder.current;
    if (!media || media.state === "inactive") return;
    keep.current = true;
    media.stop();
  }, []);

  useEffect(() => {
    let active = true;
    let stream: MediaStream | null = null;
    let audio: AudioContext | null = null;
    let timer = 0;
    keep.current = false;
    const release = () => {
      window.clearInterval(timer);
      stream?.getTracks().forEach((track) => track.stop());
      if (audio && audio.state !== "closed") void audio.close();
    };
    void navigator.mediaDevices.getUserMedia({ audio: true }).then(
      (value) => {
        stream = value;
        if (!active) return release();
        const chunks: Blob[] = [];
        const media = new MediaRecorder(value, { mimeType: type });
        recorder.current = media;
        media.ondataavailable = (event) => chunks.push(event.data);
        media.onstop = () => {
          release();
          if (!keep.current) return;
          const base = type.split(";")[0]!;
          callbacks.current.onSend(
            new File(chunks, `voice-note.${EXTENSIONS[base]}`, { type: base }),
          );
        };
        media.start();
        setRecording(true);
        audio = new AudioContext();
        const analyser = audio.createAnalyser();
        analyser.fftSize = 256;
        audio.createMediaStreamSource(value).connect(analyser);
        const samples = new Uint8Array(analyser.frequencyBinCount);
        const started = Date.now();
        timer = window.setInterval(() => {
          analyser.getByteTimeDomainData(samples);
          const peak = samples.reduce(
            (highest, sample) => Math.max(highest, Math.abs(sample - 128)),
            0,
          );
          setLevels((current) => [
            ...current.slice(1 - BARS),
            Math.min(1, peak / 64),
          ]);
          const elapsed = Math.floor((Date.now() - started) / 1_000);
          setSeconds(elapsed);
          if (elapsed >= MAX_SECONDS) {
            window.clearInterval(timer);
            media.pause();
          }
        }, 120);
      },
      () => {
        if (active) callbacks.current.onUnavailable();
      },
    );
    return () => {
      active = false;
      keep.current = false;
      if (recorder.current && recorder.current.state !== "inactive")
        recorder.current.stop();
      else release();
      recorder.current = null;
    };
  }, [type]);

  const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return (
    <div className={styles.voice}>
      <IconButton
        icon="trash"
        label={t("conversation.discardVoice")}
        onClick={onCancel}
      />
      <span className={styles.voiceClock} role="timer">
        <i aria-hidden="true" />
        <span className="wx-visually-hidden">
          {t("conversation.recording")}
        </span>
        <bdi>{clock}</bdi>
      </span>
      <span aria-hidden="true" className={styles.voiceBars}>
        {levels.map((level, index) => (
          <i
            key={index}
            style={{ blockSize: `${Math.max(12, Math.round(level * 100))}%` }}
          />
        ))}
      </span>
      <Button disabled={!recording} onClick={finish} variant="primary">
        {t("conversation.send")}
      </Button>
    </div>
  );
}
