import { createRoot } from "react-dom/client";
import { textDirection } from "../../../lib/i18n/locales.ts";
import { WebChatWidget } from "../WebChatWidget";
import { acceptParent } from "./protocol.ts";
import { frameTransport } from "./relay.ts";
import "./frame.css";

const container = document.querySelector<HTMLElement>("main[data-chat]")!;
const { widgetId, parentOrigin, brand } = JSON.parse(
  decodeURIComponent(container.dataset.chat!),
);
acceptParent(widgetId, parentOrigin, (port, locale) => {
  document.documentElement.dir = textDirection(locale);
  document.documentElement.lang = locale;
  document.title = brand.name;
  const root = createRoot(container);
  function escape(event: KeyboardEvent) {
    if (
      event.key === "Escape" &&
      !event.isComposing &&
      event.target === document.body
    )
      close();
  }
  function close() {
    window.removeEventListener("keydown", escape);
    window.removeEventListener("pagehide", close);
    port.postMessage({ type: "close" });
    port.close();
    root.unmount();
  }
  window.addEventListener("pagehide", close);
  window.addEventListener("keydown", escape);
  root.render(
    <WebChatWidget
      locale={locale}
      brand={brand}
      transport={frameTransport(port, close)}
      onClose={close}
    />,
  );
});
