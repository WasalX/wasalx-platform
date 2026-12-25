"use client";

import { useId, useState } from "react";
import { formatInitials } from "../../lib/i18n/format";
import { Avatar, IconButton } from "../design-system/kit";
import { useI18n } from "../I18nProvider";
import { ActionMenu } from "./ActionMenu";
import { useHeldButton } from "./AnchoredLayer";
import type { ConversationHeaderProps } from "./contracts";
import styles from "./ConversationHeader.module.css";

export function ConversationHeader({
  actions,
  detailsOpen,
  group,
  headingRef,
  menu,
  name,
  onBack,
  onDetails,
  status,
}: ConversationHeaderProps) {
  const { locale, t } = useI18n();
  const menuId = useId();
  const { button, holder } = useHeldButton();
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <header className={styles.header}>
      <IconButton
        className={styles.back}
        icon="chevronstart"
        label={t("conversationPieces.header.back")}
        onClick={onBack}
      />
      <div className={styles.identity}>
        <Avatar
          badge={group ? "groups" : undefined}
          initials={formatInitials(name, locale)}
          name={name}
        />
        <div className={styles.text}>
          <h2 ref={headingRef} tabIndex={-1} title={name}>
            <bdi>{name}</bdi>
          </h2>
          {status ? <div className={styles.status}>{status}</div> : null}
        </div>
        {onDetails ? (
          // Phones have no room for the icon: the name opens the details.
          <button
            aria-expanded={Boolean(detailsOpen)}
            aria-label={t("conversationPieces.header.details")}
            className={styles.identityButton}
            onClick={onDetails}
            type="button"
          />
        ) : null}
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
      {menu?.length ? (
        <span className={styles.menu} ref={holder}>
          <IconButton
            aria-controls={menuOpen ? menuId : undefined}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            icon="dots"
            label={t("conversationPieces.header.more")}
            onClick={() => setMenuOpen(true)}
          />
        </span>
      ) : null}
      {onDetails ? (
        <IconButton
          aria-expanded={Boolean(detailsOpen)}
          className={styles.details}
          icon="info"
          label={t("conversationPieces.header.details")}
          onClick={onDetails}
        />
      ) : null}
      {menuOpen && menu ? (
        <ActionMenu
          actions={menu}
          alignEnd
          anchorRef={button}
          id={menuId}
          label={t("conversationPieces.header.more")}
          onClose={() => setMenuOpen(false)}
        />
      ) : null}
    </header>
  );
}
