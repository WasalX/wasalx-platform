"use client";
import { busyButton } from "../design-system/primitives";

import { formatNumber } from "../../lib/i18n/format";
import { useI18n } from "../I18nProvider";
import { ModalDialog } from "../ModalDialog";
import type { BotCommand } from "./BotChats";
import type { Row } from "./shared";

type DialogProps = {
  close: () => void;
  error: string | null;
  saving: boolean;
};

function ConfirmDialog({
  action,
  children,
  close,
  confirm,
  error,
  id,
  saving,
  title,
}: DialogProps & {
  action: string;
  children: string;
  confirm: () => void;
  id: string;
  title: string;
}) {
  const { t } = useI18n();
  return (
    <ModalDialog close={close} className="modal-backdrop" aria-labelledby={id}>
      <div className="modal bot-confirm">
        <div>
          <h2 id={id}>{title}</h2>
          <p>{children}</p>
          {error ? (
            <p className="bot-inline-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
        <span>
          <button
            data-modal-initial-focus
            className="button secondary"
            onClick={close}
            type="button"
          >
            {t("automation.common.cancel")}
          </button>
          <button
            className="button primary"
            disabled={saving}
            {...busyButton(saving)}
            onClick={confirm}
            type="button"
          >
            {action}
          </button>
        </span>
      </div>
    </ModalDialog>
  );
}

export function PublishDialog({
  activate,
  row,
  ...props
}: DialogProps & { activate: () => void; row: Row }) {
  const { locale, t } = useI18n();
  return (
    <ConfirmDialog
      {...props}
      action={t(
        props.saving ? "bot.activation.activating" : "bot.activation.confirm",
      )}
      confirm={activate}
      id="bot-activate-title"
      title={t("bot.activation.title", {
        version: formatNumber(Number(row.version), locale),
      })}
    >
      {t("bot.activation.description")}
    </ConfirmDialog>
  );
}

const commandText = {
  RESUME_BOT: {
    title: "bot.command.resumeTitle",
    help: "bot.command.resumeHelp",
    action: "bot.command.resume",
  },
  RETRY_ACTION: {
    title: "bot.command.retryTitle",
    help: "bot.command.retryHelp",
    action: "bot.command.retry",
  },
  HANDOFF_TO_HUMAN: {
    title: "bot.command.handoffTitle",
    help: "bot.command.handoffHelp",
    action: "bot.command.handoff",
  },
  CLOSE: {
    title: "bot.command.closeTitle",
    help: "bot.command.closeHelp",
    action: "bot.command.close",
  },
} as const;

export function CommandDialog({
  action,
  confirm,
  ...props
}: DialogProps & { action: BotCommand; confirm: () => void }) {
  const { t } = useI18n();
  const text = commandText[action];
  return (
    <ConfirmDialog
      {...props}
      action={t(props.saving ? "bot.command.saving" : text.action)}
      confirm={confirm}
      id="bot-command-title"
      title={t(text.title)}
    >
      {t(text.help)}
    </ConfirmDialog>
  );
}

export function NumberStateDialog({
  confirmAssignmentState,
  row,
  ...props
}: DialogProps & { confirmAssignmentState: () => void; row: Row }) {
  const { t } = useI18n();
  const on = row.state === "ACTIVE";
  const action = t(on ? "bot.assignments.pause" : "bot.assignments.resume");
  return (
    <ConfirmDialog
      {...props}
      action={action}
      confirm={confirmAssignmentState}
      id="bot-assignment-state-title"
      title={`${action} · ${String(row.connection_name)}`}
    >
      {t(on ? "bot.assignments.paused" : "bot.assignments.active")}
    </ConfirmDialog>
  );
}
