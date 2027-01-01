/// <reference types="vite/client" />
import {
  isLocale,
  textDirection,
  type Locale,
} from "../../../lib/i18n/locales.ts";
import { englishWebChat } from "../../../lib/i18n/messages/en/web-chat.ts";
import { arabicWebChat } from "../../../lib/i18n/messages/ar/web-chat.ts";
import type { ChatTransport } from "../chat.ts";
import tokens from "../../design-system/tokens.css?inline";
import styles from "./launcher.css?inline";
import { connectFrame, httpsOrigin, identifier } from "./protocol.ts";
import { serveChat } from "./relay.ts";

export function mountWebChat({
  target,
  locale,
  widgetOrigin,
  widgetId,
  transport,
}: {
  target: HTMLElement;
  locale: Locale;
  widgetOrigin: string;
  widgetId: string;
  transport: ChatTransport;
}) {
  if (
    window !== window.top ||
    !httpsOrigin(location.origin) ||
    !httpsOrigin(widgetOrigin) ||
    widgetOrigin === location.origin ||
    !identifier(widgetId) ||
    !isLocale(locale) ||
    typeof transport?.start !== "function"
  )
    throw new Error("Invalid web chat embed");

  const t = locale === "ar" ? arabicWebChat : englishWebChat;
  const host = document.createElement("div");
  const shadow = host.attachShadow({ mode: "open" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(tokens.replaceAll(":root", ":host") + styles);
  shadow.adoptedStyleSheets = [sheet];
  const panel = document.createElement("div");
  panel.className = "theme-system";
  panel.lang = locale;
  panel.dir = textDirection(locale);
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = t.start;
  button.ariaExpanded = "false";
  const error = document.createElement("span");
  error.setAttribute("role", "alert");
  panel.appendChild(error);
  panel.appendChild(button);
  shadow.append(panel);
  target.appendChild(host);

  let dismiss: (() => void) | undefined;
  button.onkeydown = (event) => {
    if (event.key === "Escape") dismiss?.();
  };
  button.onclick = () => {
    if (dismiss) return dismiss();
    error.textContent = "";
    const controller = new AbortController();
    const { signal } = controller;
    const frame = document.createElement("iframe");
    frame.title = t.transcript;
    // Only the origin selects the CSP ancestor. Native form navigation stays
    // blocked by CSP, but the sandbox must allow the widget's submit events.
    frame.referrerPolicy = "origin";
    frame.sandbox.add("allow-scripts", "allow-same-origin", "allow-forms");
    frame.setAttribute("credentialless", "");
    frame.hidden = true;
    frame.src = `${widgetOrigin}/web-chat/frames/${widgetId}`;
    button.ariaBusy = "true";
    button.textContent = t.close;
    function close() {
      if (signal.aborted) return;
      const restore = shadow.activeElement !== null;
      controller.abort();
      clearTimeout(timeout);
      frame.remove();
      dismiss = undefined;
      button.ariaExpanded = "false";
      button.ariaBusy = "false";
      button.textContent = t.start;
      if (restore) button.focus({ preventScroll: true });
    }
    dismiss = close;
    const timeout = setTimeout(() => {
      close();
      error.textContent = t.startFailed;
    }, 15000);
    window.addEventListener("pagehide", close, { signal });
    frame.onload = () => {
      // A navigation must never inherit this conversation.
      frame.onload = close;
      connectFrame(
        frame.contentWindow!,
        widgetOrigin,
        widgetId,
        locale,
        (port) => {
          clearTimeout(timeout);
          serveChat(port, transport, signal, close);
          button.ariaBusy = "false";
          button.ariaExpanded = "true";
          frame.hidden = false;
          if (shadow.activeElement === button) frame.focus();
        },
        signal,
      );
    };
    panel.insertBefore(frame, error);
  };

  return () => {
    dismiss?.();
    host.remove();
  };
}
