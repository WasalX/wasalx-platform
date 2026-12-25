"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import styles from "./AccountPanel.module.css";
import {
  createAvailability,
  HIDDEN_AVAILABILITY,
  type AvailabilityView,
} from "./availability";
import { Avatar, Card, SectionHead } from "./design-system/kit";
import { Button } from "./design-system/primitives";
import { useI18n } from "./I18nProvider";
import type { WorkspaceExecutor } from "./settings/workspace-executor";
import { setSlashShortcut, useSlashShortcut } from "./slash-shortcut";

function AvailabilityRow({ execute }: { execute: WorkspaceExecutor }) {
  const { t } = useI18n();
  const [view, setView] = useState<AvailabilityView>(HIDDEN_AVAILABILITY);
  const control = useRef<ReturnType<typeof createAvailability> | null>(null);
  useEffect(() => {
    const next = createAvailability(execute, setView);
    control.current = next;
    void next.load();
    return next.stop;
  }, [execute]);
  if (view.available === null) return null;
  const unknown = view.problem === "unknown";
  return (
    <div className={styles.setting}>
      <span id="account-available">{t("account.available")}</span>
      <button
        aria-busy={view.saving || undefined}
        aria-checked={view.available}
        aria-describedby={view.problem ? "account-availability" : undefined}
        aria-disabled={view.saving || unknown || undefined}
        aria-labelledby="account-available"
        className={styles.switch}
        onClick={() => void control.current?.toggle()}
        role="switch"
        type="button"
      >
        <span aria-hidden="true" />
      </button>
      {view.problem ? (
        <div className={styles.problem}>
          <p id="account-availability" role="alert">
            {t(
              unknown
                ? "account.availabilityUnknown"
                : "account.availabilityFailed",
            )}
          </p>
          {unknown ? (
            <Button onClick={() => void control.current?.checkAgain()}>
              {t("account.checkAgain")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** What the avatar opens: person, workspace, availability, language, appearance, sign out. */
export function AccountPanel(props: {
  person: { name: string; email: string; role: string; initials: string };
  /** The shell's own workspace switcher, kept as it is. */
  workspace: ReactNode;
  language: ReactNode;
  theme: "light" | "dark";
  onThemeChange: () => void;
  /** Absent for people who cannot answer conversations. Must keep its identity between renders. */
  availability?: WorkspaceExecutor;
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
        {props.availability ? (
          <AvailabilityRow execute={props.availability} />
        ) : null}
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
            {(["light", "dark"] as const).map((option) => (
              <button
                aria-pressed={option === theme}
                key={option}
                onClick={() => {
                  if (option !== theme) props.onThemeChange();
                }}
                type="button"
              >
                {t(option === "light" ? "account.light" : "account.dark")}
              </button>
            ))}
          </div>
        </div>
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
      </Card>
      <Card aria-labelledby="account-workspaces">
        <SectionHead id="account-workspaces" title={t("account.workspaces")} />
        {props.workspace}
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
