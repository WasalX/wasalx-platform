"use client";
import { useI18n } from "../I18nProvider";
import { MarketingIcon } from "../MarketingIcon";
import styles from "./People.module.css";

/** The usual state is a quiet check; only exceptions get a filled tag. */
export function ActiveMark() {
  const { t } = useI18n();
  return (
    <span className={`status ${styles.active}`}>
      <MarketingIcon name="check" />
      {t("teamsAdmin.active")}
    </span>
  );
}
