"use client";

import { lazy, Suspense, type ReactNode } from "react";
import styles from "./AccountPanel.module.css";
import { AlertPreferences } from "./AlertPreferences";
import { AvailabilityRow } from "./AvailabilityRow";
import { Avatar, Card, SectionHead } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { setSlashShortcut, useSlashShortcut } from "./slash-shortcut";

export type ThemeChoice = "system" | "light" | "dark";

const AccountSecurity = lazy(() =>
  import("./AccountSecurity").then(({ AccountSecurity: component }) => ({
    default: component,
  })),
);

// The shell loads both at once, only when the account page opens.
export { WorkspaceSwitcher } from "./WorkspaceSwitcher";

/** What the avatar opens: person, workspace, availability, language, appearance, sign out. */
export function AccountPanel(props: {
  person: { name: string; email: string; role: string; initials: string };
  /** The shell's own workspace switcher, kept as it is. */
  workspace: ReactNode;
  language: ReactNode;
  theme: ThemeChoice;
  onThemeChange: (choice: ThemeChoice) => void;
  /** Absent for people who cannot answer conversations. Must keep its identity between renders. */
  availability?: WorkspaceExecutor;
  /** Who to ask about this workspace, when it names someone. */
  contactEmail?: string | null;
  mutationHeaders: Record<string, string>;
  /** Absent where there are no release notes to read. */
  onOpenReleases?: () => void;
  onRenamed: (name: string) => void;
  signingOut: boolean;
  onSignOut: () => void;
}) {
  const { t } = useI18n();
  const { person, theme } = props;
  const slashOn = useSlashShortcut();
  return (
    <div className={styles.panel}>
      <Card as="div" className={styles.person}>
        <Avatar initials={person.initials} name={person.name} />
        <span className={styles.identity}>
          <b>
            <bdi>{person.name}</bdi>
          </b>
          <small>
            <bdi>{person.email}</bdi>
          </small>
        </span>
        <span className={styles.role}>{person.role}</span>
      </Card>
      <Card as="div" className={styles.settings}>
        <div className={styles.setting}>
          <span>{t("account.language")}</span>
          <div className={styles.language}>{props.language}</div>
        </div>
        <div className={styles.setting}>
          <span id="account-appearance">{t("account.appearance")}</span>
          <div
            aria-labelledby="account-appearance"
            className={styles.choice}
            role="group"
          >
            {(["system", "light", "dark"] as const).map((option) => (
              <button
                aria-pressed={option === theme}
                key={option}
                onClick={() => props.onThemeChange(option)}
                type="button"
              >
                {t(`account.${option}`)}
              </button>
            ))}
          </div>
        </div>
        {props.availability ? (
          <AvailabilityRow execute={props.availability} />
        ) : null}
        <div className={styles.setting}>
          <span id="account-slash">{t("account.slashShortcut")}</span>
          <button
            aria-checked={slashOn}
            aria-labelledby="account-slash"
            className={styles.switch}
            onClick={() => setSlashShortcut(!slashOn)}
            role="switch"
            type="button"
          >
            <span aria-hidden="true" />
          </button>
        </div>
        {props.onOpenReleases ? (
          <div className={styles.setting}>
            <span>{t("shell.settings.releases")}</span>
            <Button onClick={props.onOpenReleases}>{t("releases.open")}</Button>
          </div>
        ) : null}
      </Card>
      <AlertPreferences mutationHeaders={props.mutationHeaders} />
      <Suspense fallback={null}>
        <AccountSecurity
          mutationHeaders={props.mutationHeaders}
          onRenamed={props.onRenamed}
        />
      </Suspense>
      <Card aria-labelledby="account-workspaces" className={styles.workspaces}>
        <SectionHead id="account-workspaces" title={t("account.workspaces")} />
        {props.workspace}
        {props.contactEmail ? (
          <div className={styles.setting}>
            <span>{t("account.contact")}</span>
            <a className={styles.contact} href={`mailto:${props.contactEmail}`}>
              <bdi dir="ltr">{props.contactEmail}</bdi>
            </a>
          </div>
        ) : null}
      </Card>
      <Button
        className={styles.signOut}
        loading={props.signingOut}
        onClick={props.onSignOut}
      >
        {t("tenant.profile.signOut")}
      </Button>
    </div>
  );
}
