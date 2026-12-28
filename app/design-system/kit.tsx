"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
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
export const Tag = /*#__PURE__*/ memo(function Tag({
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
});

type AvatarProps = {
  /** Small mark on the corner, such as the group icon. */
  badge?: IconName;
  initials: string;
  /** Picks the color; the visible name stands beside the avatar. */
  name: string;
  size?: "small" | "medium" | "large";
};

export function Avatar(props: AvatarProps) {
  return <AvatarView {...props} />;
}

const AvatarView = /*#__PURE__*/ memo(function AvatarView({
  badge,
  initials,
  name,
  size = "medium",
}: AvatarProps) {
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
});

type IconTileProps = {
  filled?: boolean;
  hue?: Hue;
  icon: IconName;
};

export function IconTile(props: IconTileProps) {
  return <IconTileView {...props} />;
}

const IconTileView = /*#__PURE__*/ memo(function IconTileView({
  filled = false,
  hue = "gray",
  icon,
}: IconTileProps) {
  return (
    <span
      aria-hidden="true"
      className={join(styles.tile, filled && styles.filled)}
      data-hue={hue}
    >
      <MarketingIcon name={icon} />
    </span>
  );
});

/** An icon-only button. The label is its accessible name and its tooltip. */
export const IconButton = /*#__PURE__*/ memo(function IconButton({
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
});

/** Section title with an optional link or button at its end. */
export const SectionHead = /*#__PURE__*/ memo(function SectionHead({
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
});

export const Card = /*#__PURE__*/ memo(function Card({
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
});

/** One row of a list card: tile or avatar, title, one line of detail, then tags or an action. */
export const Row = /*#__PURE__*/ memo(function Row({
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
});

function SegmentedInner<Value extends string>({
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

/** Two to five short choices in one control, such as All, Waiting and Mine. */
export const Segmented = /*#__PURE__*/ memo(
  SegmentedInner,
) as typeof SegmentedInner;

/** Empty lists: icon, one short line and at most one action. */
export const EmptyNote = /*#__PURE__*/ memo(function EmptyNote({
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
});

export type InfoHintProps = {
  /** Logical inline alignment of the popover relative to the icon trigger. */
  align?: "start" | "end";
  /** Concise explanation revealed on hover, keyboard focus, or tap. */
  children: ReactNode;
  className?: string;
  /** Icon rendered inside the compact trigger button (defaults to "info"). */
  icon?: IconName;
  /** Accessible label for the icon-only disclosure trigger. */
  label: string;
};

/**
 * Progressive disclosure hint: icon-only trigger that opens on desktop hover/focus
 * and toggles as a dismissible popover on touch devices, with logical LTR/RTL alignment.
 */
export const InfoHint = /*#__PURE__*/ memo(function InfoHint({
  align = "end",
  children,
  className,
  icon = "info",
  label,
}: InfoHintProps) {
  const panelId = useId();
  const rootRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const open = pinned || hovered || focused;

  const dismiss = useCallback((restoreFocus = false) => {
    setPinned(false);
    setHovered(false);
    setFocused(false);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      if (
        rootRef.current &&
        event.target instanceof Node &&
        !rootRef.current.contains(event.target)
      ) {
        dismiss(false);
      }
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        dismiss(
          Boolean(
            rootRef.current &&
            document.activeElement &&
            rootRef.current.contains(document.activeElement),
          ),
        );
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [dismiss, open]);

  const handlePointerEnter = useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      if (event.pointerType === "mouse") setHovered(true);
    },
    [],
  );

  const handlePointerLeave = useCallback(
    (event: PointerEvent<HTMLSpanElement>) => {
      if (event.pointerType === "mouse") setHovered(false);
    },
    [],
  );

  const handleFocus = useCallback(() => {
    setFocused(true);
  }, []);

  const handleBlur = useCallback((event: FocusEvent<HTMLSpanElement>) => {
    if (
      !event.relatedTarget ||
      !rootRef.current?.contains(event.relatedTarget as Node)
    ) {
      setFocused(false);
    }
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "Escape" && open) {
        event.preventDefault();
        event.stopPropagation();
        dismiss(true);
      }
    },
    [dismiss, open],
  );

  const handleToggle = useCallback(() => {
    setPinned((current) => !current);
  }, []);

  return (
    <span
      className={join(styles.infoHint, className)}
      data-open={open ? "true" : "false"}
      onBlur={handleBlur}
      onFocus={handleFocus}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      ref={rootRef}
    >
      <button
        aria-controls={panelId}
        aria-describedby={open ? panelId : undefined}
        aria-expanded={open}
        aria-label={label}
        className={styles.infoTrigger}
        onClick={handleToggle}
        onKeyDown={handleKeyDown}
        ref={triggerRef}
        type="button"
      >
        <MarketingIcon name={icon} />
      </button>
      <span
        className={join(
          styles.infoPopover,
          align === "start" ? styles.infoStart : styles.infoEnd,
        )}
        hidden={!open}
        id={panelId}
        role="tooltip"
      >
        {children}
      </span>
    </span>
  );
});

/** Alias for InfoHint when referenced as a progressive disclosure popover. */
export const InfoPopover = InfoHint;
