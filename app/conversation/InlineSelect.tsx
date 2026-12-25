import { MarketingIcon } from "../MarketingIcon";
import styles from "./ConversationDetails.module.css";

/** A native select that reads like text with a chevron. */
export function InlineSelect({
  className,
  disabled,
  id,
  label,
  onChange,
  options,
  value,
}: {
  className?: string;
  disabled: boolean;
  id?: string;
  label?: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
  value: string;
}) {
  return (
    <span className={`${styles.select}${className ? ` ${className}` : ""}`}>
      <select
        aria-label={label}
        disabled={disabled}
        id={id}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <MarketingIcon name="chevrondown" />
    </span>
  );
}
