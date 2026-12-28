"use client";

import { Suspense, useState } from "react";
import { IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { useHeldButton } from "./AnchoredLayer";
import { onDemand } from "./on-demand";
import styles from "./EmojiPicker.module.css";

const EmojiGrid = onDemand(async () => (await import("./EmojiGrid")).EmojiGrid);

/** The smiley button with its panel. onPick runs after the panel closed, so it may move focus. */
export function EmojiPicker({
  disabled,
  onPick,
}: {
  disabled?: boolean;
  onPick: (emoji: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { button: trigger, holder } = useHeldButton();
  return (
    <span className={styles.holder} ref={holder}>
      <IconButton
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        icon="smile"
        label={t("conversationPieces.emoji.open")}
        onClick={() => setOpen(true)}
      />
      {open ? (
        <Suspense fallback={null}>
          <EmojiGrid
            anchorRef={trigger}
            onClose={() => setOpen(false)}
            onPick={(emoji) => {
              trigger.current?.focus({ preventScroll: true });
              setOpen(false);
              onPick(emoji);
            }}
          />
        </Suspense>
      ) : null}
    </span>
  );
}
