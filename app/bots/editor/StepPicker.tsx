"use client";

import type { BotFlowNode } from "../../../packages/core/src/bot-flow";
import { IconButton, IconTile } from "../../design-system/kit";
import { useI18n } from "../../I18nProvider";
import { ModalDialog } from "../../ModalDialog";
import styles from "./editor.module.css";
import { NODE_TYPES, STEP_LOOK, nodeTitle } from "./flow-model";

export function StepPicker({
  close,
  pick,
}: {
  close: () => void;
  pick: (type: BotFlowNode["type"]) => void;
}) {
  const { t } = useI18n();
  return (
    <ModalDialog
      aria-labelledby="bot-step-picker-title"
      className="modal-backdrop"
      close={close}
    >
      <div className={`modal ${styles.picker}`}>
        <div className={styles.panelHead}>
          <h2 id="bot-step-picker-title">{t("bot.canvas.palette")}</h2>
          <IconButton
            icon="close"
            label={t("automation.common.cancel")}
            onClick={close}
          />
        </div>
        <ul>
          {NODE_TYPES.map((type, index) => (
            <li key={type}>
              <button
                data-modal-initial-focus={index === 0 || undefined}
                data-step-type={type}
                onClick={() => pick(type)}
                type="button"
              >
                <IconTile {...STEP_LOOK[type]} />
                <span>{nodeTitle(type, t)}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </ModalDialog>
  );
}
