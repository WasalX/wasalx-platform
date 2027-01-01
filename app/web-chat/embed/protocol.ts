import { isLocale, type Locale } from "../../../lib/i18n/locales.ts";

export function httpsOrigin(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^https:\/\/[a-z0-9.[\]:-]+$/u.test(value) &&
    URL.canParse(value) &&
    new URL(value).origin === value
  );
}

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
}

const hello = "wasalx.chat.v1.connect";
const ready = "wasalx.chat.v1.ready";

// The port belongs to the accepting document, not the WindowProxy (which
// survives navigation). Neither side accepts application messages on window.
export function connectFrame(
  frame: Window,
  origin: string,
  widgetId: string,
  locale: Locale,
  accept: (port: MessagePort) => void,
  signal: AbortSignal,
) {
  const nonce = crypto.randomUUID();
  function receive(event: MessageEvent) {
    if (
      event.source !== frame ||
      event.origin !== origin ||
      event.data?.type !== ready ||
      event.data.nonce !== nonce ||
      event.ports.length !== 1
    )
      return;
    window.removeEventListener("message", receive);
    accept(event.ports[0]);
  }
  window.addEventListener("message", receive, { signal });
  frame.postMessage({ type: hello, widgetId, locale, nonce }, origin);
}

export function acceptParent(
  widgetId: string,
  parentOrigin: string,
  mount: (port: MessagePort, locale: Locale) => void,
) {
  const parent = window.parent;
  if (parent === window || parent !== window.top) return;
  function receive(event: MessageEvent) {
    const data = event.data;
    if (
      event.source !== parent ||
      !httpsOrigin(event.origin) ||
      event.origin === window.location.origin ||
      event.origin !== parentOrigin ||
      data?.type !== hello ||
      data.widgetId !== widgetId ||
      !isLocale(data.locale) ||
      !identifier(data.nonce)
    )
      return;
    window.removeEventListener("message", receive);
    const { port1, port2 } = new MessageChannel();
    mount(port1, data.locale);
    parent.postMessage({ type: ready, nonce: data.nonce }, event.origin, [
      port2,
    ]);
  }
  window.addEventListener("message", receive);
}
