"use client";

import { useI18n } from "../I18nProvider";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import { Button } from "../design-system/primitives";
import type { Hue } from "../design-system/kit";
import { formatDateTime } from "../../lib/i18n/format";
import {
  verificationCompletedAt,
  type MailboxRow,
} from "../../lib/mailbox-contract";
import styles from "../teams/AdminPages.module.css";

type State =
  "working" | "notTested" | "checking" | "passed" | "failed" | "unknown";
const LOOK: Record<State, { hue: Hue; icon: IconName }> = {
  working: { hue: "teal", icon: "check" },
  notTested: { hue: "gray", icon: "email" },
  checking: { hue: "amber", icon: "clock" },
  passed: { hue: "teal", icon: "check" },
  failed: { hue: "coral", icon: "alert" },
  unknown: { hue: "amber", icon: "alert" },
};

/** A result counts only for the settings it was made with. */
export function mailboxTestState(row: MailboxRow): State {
  if (row.active) return "working";
  if (row.verification === "RUNNING") return "checking";
  if (row.verification === "FAILED") return "failed";
  if (row.verification === "UNKNOWN") return "unknown";
  return row.verification === "VERIFIED" &&
    row.verification_version === row.version
    ? "passed"
    : "notTested";
}

export function MailboxTest({
  dirty,
  disabled,
  mailReady,
  onActivate,
  onCheck,
  onPause,
  onRecheck,
  onTest,
  row,
}: {
  dirty: boolean;
  disabled: boolean;
  mailReady: boolean;
  onActivate: () => void;
  onCheck: () => void;
  onPause: () => void;
  onRecheck: () => void;
  onTest: () => void;
  row: MailboxRow;
}) {
  const { locale, t } = useI18n();
  const state = mailboxTestState(row);
  const { hue, icon } = LOOK[state];
  const blocked = disabled || dirty;
  const at = verificationCompletedAt(row);
  const completed = at ? formatDateTime(at, locale) : "";
  const test = (
    <Button disabled={blocked || !row.editable} onClick={onTest}>
      {t("mailboxes.verify")}
    </Button>
  );
  return (
    <div className={styles.band} data-hue={hue} data-test-state={state}>
      <MarketingIcon name={icon} />
      <div className={styles.bandText}>
        <div role="status">
          <b>{t(`emailSetup.${state}Title`)}</b>
          <p>
            {t(
              dirty
                ? "emailSetup.saveFirst"
                : state === "working"
                  ? "mailboxes.pauseHelp"
                  : `emailSetup.${state}Body`,
            )}
          </p>
        </div>
        {at && completed ? (
          <small>
            {t("mailboxes.verifiedAt")} <time dateTime={at}>{completed}</time>
          </small>
        ) : null}
      </div>
      <div className={styles.actions}>
        {state === "working" ? (
          <Button disabled={blocked} onClick={onPause}>
            {t("mailboxes.pause")}
          </Button>
        ) : state === "checking" ? (
          <Button disabled={blocked} onClick={onCheck}>
            {t("emailSetup.checkAgain")}
          </Button>
        ) : state === "unknown" ? (
          <>
            <Button disabled={blocked} onClick={onRecheck}>
              {t("mailboxes.recheck")}
            </Button>
            {test}
          </>
        ) : (
          test
        )}
        {state === "passed" ? (
          <Button
            disabled={blocked || !mailReady || !row.editable}
            onClick={onActivate}
            variant="primary"
          >
            {t("mailboxes.activate")}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
