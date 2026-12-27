import type { ButtonHTMLAttributes, ReactNode } from "react";
import { MarketingIcon, type IconName } from "../MarketingIcon";
import styles from "./kit.module.css";

export const HUES = [
  "violet",
  "teal",
  "amber",
  "coral",
  "sky",
  "pink",
  "lime",
  "gray",
] as const;
export type Hue = (typeof HUES)[number];

const join = (...names: (string | false | undefined)[]) =>
  names.filter(Boolean).join(" ");

/** The same name always gets the same color, in every list and on every screen. */
export function hueFor(value: string): Hue {
  let hash = 0;
  for (const character of value)
    hash = (hash * 31 + character.codePointAt(0)!) >>> 0;
  return HUES[hash % (HUES.length - 1)]!;
}

/** Status tags are filled; every other tag is an outline with a colored icon or dot. */
export function Tag({
  children,
  className,
  filled = false,
  hue = "gray",
  icon,
}: {
  children: ReactNode;
  className?: string;
  filled?: boolean;
  hue?: Hue;
  icon?: IconName;
}) {
  return (
    <span
      className={join(styles.tag, filled && styles.filled, className)}
      data-hue={hue}
    >
      {icon ? (
        <MarketingIcon name={icon} />
      ) : filled ? null : (
        <i aria-hidden="true" className={styles.dot} />
      )}
      <bdi>{children}</bdi>
    </span>
  );
}

export function Avatar({
  badge,
  initials,
  name,
  size = "medium",
}: {
  /** Small mark on the corner, such as the group icon. */
  badge?: IconName;
  initials: string;
  /** Picks the color; the visible name stands beside the avatar. */
  name: string;
  size?: "small" | "medium" | "large";
}) {
  return (
    <span
      aria-hidden="true"
      className={join(styles.avatar, styles[size])}
      data-hue={hueFor(name)}
    >
      {initials}
      {badge ? (
        <span className={styles.badge} data-hue="teal">
          <MarketingIcon name={badge} />
        </span>
      ) : null}
    </span>
  );
}

export function IconTile({
  filled = false,
  hue = "gray",
  icon,
}: {
  filled?: boolean;
  hue?: Hue;
  icon: IconName;
}) {
  return (
    <span
      aria-hidden="true"
      className={join(styles.tile, filled && styles.filled)}
      data-hue={hue}
    >
      <MarketingIcon name={icon} />
    </span>
  );
}

/** An icon-only button. The label is its accessible name and its tooltip. */
export function IconButton({
  className,
  icon,
  label,
  type = "button",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: IconName;
  label: string;
}) {
  return (
    <button
      {...props}
      aria-label={label}
      className={join(styles.iconButton, className)}
      title={label}
      type={type}
    >
      <MarketingIcon name={icon} />
    </button>
  );
}

/** Section title with an optional link or button at its end. */
export function SectionHead({
  action,
  id,
  title,
}: {
  action?: ReactNode;
  id?: string;
  title: ReactNode;
}) {
  return (
    <div className={styles.sectionHead}>
      <h2 id={id}>{title}</h2>
      {action}
    </div>
  );
}

export function Card({
  as: Element = "section",
  children,
  className,
  flush = false,
  ...props
}: {
  as?: "section" | "div" | "article" | "li";
  children: ReactNode;
  className?: string;
  /** Rows run edge to edge. */
  flush?: boolean;
  id?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  return (
    <Element
      {...props}
      className={join(styles.card, flush && styles.flush, className)}
    >
      {children}
    </Element>
  );
}

/** One row of a list card: tile or avatar, title, one line of detail, then tags or an action. */
export function Row({
  children,
  detail,
  end,
  lead,
  onOpen,
  title,
}: {
  children?: ReactNode;
  detail?: ReactNode;
  end?: ReactNode;
  lead?: ReactNode;
  /** Makes the whole row open a record; the title is the button. */
  onOpen?: () => void;
  title: ReactNode;
}) {
  return (
    <div className={styles.row} data-opens={onOpen ? "true" : undefined}>
      {lead}
      <span className={styles.rowText}>
        {onOpen ? (
          <button className={styles.rowTitle} onClick={onOpen} type="button">
            {title}
          </button>
        ) : (
          <b className={styles.rowTitle}>{title}</b>
        )}
        {detail ? <small>{detail}</small> : null}
        {children}
      </span>
      {end ? <span className={styles.rowEnd}>{end}</span> : null}
    </div>
  );
}

/** Two to five short choices in one control, such as All, Waiting and Mine. */
export function Segmented<Value extends string>({
  className,
  label,
  onChange,
  options,
  value,
}: {
  className?: string;
  label: string;
  onChange: (value: Value) => void;
  options: readonly { count?: string; label: string; value: Value }[];
  value: Value;
}) {
  return (
    <div
      aria-label={label}
      className={join(styles.segmented, className)}
      role="group"
    >
      {options.map((option) => (
        <button
          aria-pressed={option.value === value}
          key={option.value}
          onClick={() => onChange(option.value)}
          type="button"
        >
          {option.label}
          {option.count === undefined ? null : <span>{option.count}</span>}
        </button>
      ))}
    </div>
  );
}

/** Empty lists: icon, one short line and at most one action. */
export function EmptyNote({
  action,
  icon,
  title,
}: {
  action?: ReactNode;
  icon: IconName;
  title: string;
}) {
  return (
    <div className={styles.empty}>
      <IconTile icon={icon} />
      <p>{title}</p>
      {action}
    </div>
  );
}
