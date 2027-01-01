"use client";

import {
  type RefObject,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { textDirection, type Locale } from "../../lib/i18n/locales";
import { englishWebChat } from "../../lib/i18n/messages/en/web-chat";
import { arabicWebChat } from "../../lib/i18n/messages/ar/web-chat";
import { Avatar, IconButton } from "../design-system/kit";
import { Button } from "../design-system/primitives";
import { MarketingIcon } from "../MarketingIcon";
import { createChat, type ChatTransport } from "./chat";
import "../design-system/tokens.css";
import "../design-system/primitives.css";
import styles from "./WebChatWidget.module.css";

type Props = {
  locale: Locale;
  brand: { name: string; welcome?: string };
  transport: ChatTransport;
  onClose: () => void;
};

const messages = { en: englishWebChat, ar: arabicWebChat };

// Mount in a dedicated frame document. Its trusted entry point supplies the
// transport for one scope and returns focus to the launcher on close.
export function WebChatWidget(props: Props) {
  return <ScopedWidget key={props.transport.scope} {...props} />;
}

function ScopedWidget(props: Props) {
  const [closed, setClosed] = useState(false);
  return closed ? null : (
    <Widget
      {...props}
      onClose={() => {
        setClosed(true);
        props.onClose();
      }}
    />
  );
}

function Widget({ locale, brand, transport, onClose }: Props) {
  const t = messages[locale];
  const [chat] = useState(() => createChat(transport));
  const state = useSyncExternalStore(
    chat.subscribe,
    chat.snapshot,
    chat.snapshot,
  );
  useLayoutEffect(() => chat.close, [chat]);
  const [error, setError] = useState<"missingName" | "invalidEmail">();
  const errorId = useId();
  const [file, setFile] = useState<File>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const focusComposer = useRef(false);
  const live = state.phase === "chat";
  const starting = state.phase === "starting";
  const connected = state.connection === "connected";

  useLayoutEffect(() => {
    if (live && focusComposer.current) composer.current?.focus();
  }, [live]);

  useLayoutEffect(() => {
    if (log.current && follow.current)
      log.current.scrollTop = log.current.scrollHeight;
  }, [state.messages, file]);

  function close() {
    chat.close();
    onClose();
  }

  return (
    <section
      className={`theme-system ${styles.widget}`}
      aria-label={brand.name}
      dir={textDirection(locale)}
      lang={locale}
      onKeyDownCapture={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) close();
      }}
    >
      <header className={styles.row}>
        <Avatar
          name={brand.name}
          initials={Array.from(brand.name.trim())[0]?.toUpperCase()}
        />
        <div className={styles.identity}>
          <h1>
            <bdi>{brand.name}</bdi>
          </h1>
          {live && (
            <div role="status" className={styles.detail}>
              {t[state.connection]}
            </div>
          )}
        </div>
        <IconButton icon="close" label={t.close} onClick={close} />
      </header>
      {!live ? (
        <form
          className={styles.start}
          noValidate
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget))
              focusComposer.current = false;
          }}
          onChange={() => setError(undefined)}
          onSubmit={(event) => {
            event.preventDefault();
            const { visitor, email } = event.currentTarget
              .elements as HTMLFormControlsCollection & {
              visitor: HTMLInputElement;
              email: HTMLInputElement;
            };
            if (!visitor.value.trim() || !email.validity.valid) {
              const missing = !visitor.value.trim();
              setError(missing ? "missingName" : "invalidEmail");
              (missing ? visitor : email).focus();
              return;
            }
            focusComposer.current = true;
            void chat.start({ name: visitor.value, email: email.value });
          }}
        >
          <h2 dir="auto">{brand.welcome || t.welcome}</h2>
          <label
            className={error === "missingName" ? styles.invalid : undefined}
          >
            {t.name}
            <input
              name="visitor"
              autoComplete="name"
              required
              dir="auto"
              readOnly={starting}
              aria-invalid={error === "missingName"}
              aria-describedby={error === "missingName" ? errorId : undefined}
            />
          </label>
          <label
            className={error === "invalidEmail" ? styles.invalid : undefined}
          >
            {t.email}
            <input
              type="email"
              name="email"
              autoComplete="email"
              dir="ltr"
              readOnly={starting}
              aria-invalid={error === "invalidEmail"}
              aria-describedby={error === "invalidEmail" ? errorId : undefined}
            />
          </label>
          {(error || state.phase === "startFailed") && (
            <div id={errorId} role="alert" className={styles.error}>
              {t[error ?? "startFailed"]}
            </div>
          )}
          <Button type="submit" variant="primary" loading={starting}>
            {t.start}
          </Button>
        </form>
      ) : (
        <>
          <div
            className={styles.log}
            role="region"
            aria-label={t.transcript}
            tabIndex={0}
            ref={log}
            onScroll={({ currentTarget: el }) => {
              follow.current =
                el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
            }}
          >
            <div role="log" aria-relevant="additions text">
              {!state.messages.length && (
                <div className={styles.empty}>{t.welcome}</div>
              )}
              {state.messages.map((message) => {
                const own = message.type === "outgoing";
                const failed =
                  own &&
                  (message.status === "uploadFailed" ||
                    message.status === "unconfirmed");
                return (
                  <div
                    key={`${message.type}:${message.id}`}
                    className={own ? styles.own : styles.reply}
                  >
                    <span className="wx-visually-hidden">
                      {own ? t.you : brand.name}
                    </span>
                    <div className={styles.bubble}>
                      {own && message.fileName && (
                        <div className={styles.file}>
                          <MarketingIcon name="file" />
                          <bdi>{message.fileName}</bdi>
                        </div>
                      )}
                      {message.text && <div dir="auto">{message.text}</div>}
                    </div>
                    {own && (
                      <div className={failed ? styles.error : styles.detail}>
                        {t[message.status]}
                        {failed && (
                          <Button
                            disabled={!connected}
                            onClick={() => {
                              composer.current?.focus();
                              void chat.retry(message.id);
                            }}
                          >
                            {t.retry}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
          <Composer
            locale={locale}
            composer={composer}
            connected={connected}
            attachments={state.attachments}
            file={file}
            setFile={setFile}
            send={(body) => {
              if (!chat.send(body, file)) return false;
              follow.current = true;
              return true;
            }}
          />
        </>
      )}
    </section>
  );
}

// Keep keystrokes local so typing never re-renders the transcript.
function Composer({
  locale,
  composer,
  connected,
  attachments,
  file,
  setFile,
  send,
}: {
  locale: Locale;
  composer: RefObject<HTMLTextAreaElement | null>;
  connected: boolean;
  attachments: boolean;
  file?: File;
  setFile: (file?: File) => void;
  send: (body: string) => boolean;
}) {
  const t = messages[locale];
  const [text, setText] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  return (
    <form
      className={styles.footer}
      onSubmit={(event) => {
        event.preventDefault();
        if (!send(text)) return;

        setText("");
        setFile(undefined);
        composer.current?.focus();
      }}
    >
      {file && (
        <div className={styles.row}>
          <bdi role="status">{file.name}</bdi>
          <IconButton
            label={t.remove}
            icon="close"
            onClick={() => {
              setFile(undefined);
              composer.current?.focus();
            }}
          />
        </div>
      )}
      <div className={styles.row}>
        {attachments && (
          <>
            <input
              hidden
              type="file"
              ref={picker}
              onChange={({ currentTarget }) => {
                setFile(currentTarget.files?.[0]);
                currentTarget.value = "";
              }}
            />
            <IconButton
              label={t.attach}
              icon="clip"
              onClick={() => picker.current?.click()}
            />
          </>
        )}
        <textarea
          ref={composer}
          rows={1}
          dir={text ? "auto" : textDirection(locale)}
          aria-label={t.write}
          placeholder={t.write}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <IconButton
          type="submit"
          className={styles.send}
          icon="send"
          label={t.send}
          disabled={!connected || (!text.trim() && !file)}
        />
      </div>
    </form>
  );
}
