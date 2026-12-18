import type { ButtonHTMLAttributes, ReactNode } from "react";

export type ButtonVariant = "secondary" | "primary" | "danger";

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  loading?: boolean;
  variant?: ButtonVariant;
};

export function Button({
  children,
  className = "",
  disabled,
  loading = false,
  type = "button",
  variant = "secondary",
  ...props
}: ButtonProps) {
  const variantClass = variant === "secondary" ? "" : ` wx-button-${variant}`;
  return (
    <button
      {...props}
      aria-busy={loading || undefined}
      className={`wx-button${variantClass}${className ? ` ${className}` : ""}`}
      data-loading={loading || undefined}
      disabled={disabled || loading}
      type={type}
    >
      {loading ? <span aria-hidden="true" className="wx-spinner" /> : null}
      <span>{children}</span>
    </button>
  );
}

export type StatusTone = "neutral" | "success" | "warning" | "danger";

export function StatusBadge({
  children,
  tone = "neutral",
}: {
  children: ReactNode;
  tone?: StatusTone;
}) {
  return <span className={`wx-status wx-status-${tone}`}>{children}</span>;
}

export type OperationalStateKind =
  "loading" | "empty" | "partial" | "fatal" | "recovery";

const stateIcon: Record<OperationalStateKind, string> = {
  loading: "…",
  empty: "○",
  partial: "!",
  fatal: "×",
  recovery: "✓",
};

export function OperationalState({
  actionLabel,
  description,
  kind,
  onAction,
  title,
}: {
  actionLabel?: string;
  description: string;
  kind: OperationalStateKind;
  onAction?: () => void;
  title: string;
}) {
  return (
    <section
      aria-busy={kind === "loading" || undefined}
      aria-live={
        kind === "fatal" || kind === "partial" ? "assertive" : "polite"
      }
      className="wx-state-panel"
      data-kind={kind}
      role={kind === "fatal" ? "alert" : "status"}
    >
      <div className="wx-state-content">
        <span aria-hidden="true" className="wx-state-icon">
          {stateIcon[kind]}
        </span>
        <h3>{title}</h3>
        <p>{description}</p>
        {kind === "loading" ? (
          <span aria-hidden="true" className="wx-skeleton-stack">
            <span />
            <span />
            <span />
          </span>
        ) : null}
        {actionLabel && onAction ? (
          <Button onClick={onAction}>{actionLabel}</Button>
        ) : null}
      </div>
    </section>
  );
}

export type DataRow = {
  reference: string;
  destination: string;
  state: "Working" | "Retrying" | "Action required";
};

function statusToneForRow(state: DataRow["state"]): StatusTone {
  if (state === "Working") return "success";
  if (state === "Retrying") return "warning";
  return "danger";
}

export function DataPanel({
  density = "sparse",
  labels,
  rows,
  title,
}: {
  density?: "sparse" | "dense";
  labels: {
    reference: string;
    destination: string;
    state: string;
    count: string;
    statuses: Record<DataRow["state"], string>;
  };
  rows: DataRow[];
  title: string;
}) {
  return (
    <section className={`wx-data-panel wx-data-panel-${density}`}>
      <header>
        <h3>{title}</h3>
        <StatusBadge>{labels.count}</StatusBadge>
      </header>
      <table className="stacked-table wx-queue-table">
        <caption className="wx-visually-hidden">{title}</caption>
        <thead>
          <tr>
            <th scope="col">{labels.reference}</th>
            <th scope="col">{labels.destination}</th>
            <th scope="col">{labels.state}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.reference}>
              <td data-label={labels.reference}>
                <code dir="ltr">{row.reference}</code>
              </td>
              <td data-label={labels.destination}><bdi>{row.destination}</bdi></td>
              <td>
                <StatusBadge tone={statusToneForRow(row.state)}>
                  {labels.statuses[row.state]}
                </StatusBadge>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
