import type { ReactNode } from "react";
import styles from "./MetaPanel.module.css";

/** One card of an official WhatsApp number: title, state tag, then the content. */
export function MetaPanel({
  children,
  className,
  id,
  tag,
  title,
}: {
  children: ReactNode;
  className?: string;
  /** The id of the heading; tests and release journeys find the card by it. */
  id: string;
  tag?: ReactNode;
  title: ReactNode;
}) {
  return (
    <section
      aria-labelledby={id}
      className={`connection-detail-section ${styles.panel}${className ? ` ${className}` : ""}`}
    >
      <div className={styles.head}>
        <h3 id={id}>{title}</h3>
        {tag}
      </div>
      {children}
    </section>
  );
}

export function MetaFacts({
  items,
}: {
  items: readonly { label: string; value: ReactNode }[];
}) {
  return (
    <dl className={styles.facts}>
      {items.map((item) => (
        <div key={item.label}>
          <dt>{item.label}</dt>
          <dd>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Details most people do not need, one click away. */
export function MetaFold({
  children,
  summary,
}: {
  children: ReactNode;
  summary: ReactNode;
}) {
  return (
    <details className={styles.fold}>
      <summary>{summary}</summary>
      <div>{children}</div>
    </details>
  );
}
