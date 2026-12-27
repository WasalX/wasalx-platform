import { useId, type ReactNode } from "react";
import { Card, IconTile, type Hue } from "../design-system/kit.tsx";
import type { IconName } from "../MarketingIcon.tsx";
import styles from "./EventRules.module.css";

/** One part of a rule: When, Only if, Then, Test run, Groups or Versions. */
export function RuleCard({
  action,
  children,
  hue,
  icon,
  title,
}: {
  action?: ReactNode;
  children?: ReactNode;
  hue?: Hue;
  icon?: IconName;
  title: string;
}) {
  const id = useId();
  return (
    <Card aria-labelledby={id} className={styles.card}>
      <div className={styles.cardHead}>
        {icon ? <IconTile hue={hue} icon={icon} /> : null}
        <h3 id={id}>{title}</h3>
        {action}
      </div>
      {children}
    </Card>
  );
}
