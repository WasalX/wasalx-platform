"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../I18nProvider";

export type RoutingSelectOption = {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
};

export function RoutingCatalogSelect({
  id,
  label: fieldLabel,
  value,
  options,
  onChange,
  disabled,
  optional = false,
  required = false,
  placeholder,
  describedBy,
  error,
}: {
  id: string;
  label: string;
  value: string;
  options: RoutingSelectOption[];
  onChange: (value: string) => void;
  disabled: boolean;
  optional?: boolean;
  required?: boolean;
  placeholder: string;
  describedBy?: string;
  error?: string | null;
}) {
  const { locale, t } = useI18n();
  const selected = options.find((option) => option.value === value);
  const [search, setSearch] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = `${id}-options`;
  const query =
    search ??
    selected?.label ??
    (value && options.length
      ? t("tenant.group.routing.unavailableSelection")
      : "");
  // The clear button sits at the inline end of .routing-combobox-control, so the control takes the direction the
  // browser resolves for the field's dir="auto" value; the field's reserved end padding is then on the button's side.
  // An empty field drops dir="auto" (which Chromium resolves to ltr), so the field and control follow the page (#1514).
  const inputRef = useRef<HTMLInputElement>(null);
  const controlRef = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const input = inputRef.current;
    const control = controlRef.current;
    if (!input || !control) return;
    if (query)
      control.dir = getComputedStyle(input).direction === "rtl" ? "rtl" : "ltr";
    else control.removeAttribute("dir");
  }, [query]);
  const filtered = options.filter((option) => {
    const language = locale === "ar" ? "ar-SA" : "en-US";
    const needle = query.trim().toLocaleLowerCase(language);
    return (
      !needle ||
      `${option.label} ${option.description ?? ""}`
        .toLocaleLowerCase(language)
        .includes(needle)
    );
  });

  const choose = (option: RoutingSelectOption) => {
    if (option.disabled) return;
    onChange(option.value);
    setSearch(null);
    setOpen(false);
  };

  return (
    <div className="routing-catalog-field">
      <label htmlFor={id}>
        <span>
          {fieldLabel}
          {optional ? (
            <>
              {" "}
              <small>{t("tenant.group.routing.optional")}</small>
            </>
          ) : required ? (
            <>
              {" "}
              <span aria-hidden="true">{t("common.forms.required")}</span>
            </>
          ) : null}
        </span>
      </label>
      <div className="routing-combobox">
        <span ref={controlRef} className="routing-combobox-control">
          <input
            ref={inputRef}
            id={id}
            role="combobox"
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-expanded={open}
            aria-controls={listId}
            required={required}
            aria-invalid={error ? true : undefined}
            aria-describedby={
              [error && `${id}-error`, describedBy].filter(Boolean).join(" ") ||
              undefined
            }
            aria-activedescendant={
              open && filtered[activeIndex]
                ? `${listId}-${filtered[activeIndex].value}`
                : undefined
            }
            autoComplete="off"
            dir={query ? "auto" : undefined}
            value={query}
            disabled={disabled}
            placeholder={placeholder}
            onFocus={() => {
              setSearch("");
              setOpen(true);
              setActiveIndex(0);
            }}
            onBlur={() =>
              window.setTimeout(() => {
                setOpen(false);
                setSearch(null);
              }, 100)
            }
            onChange={(event) => {
              setSearch(event.target.value);
              setOpen(true);
              setActiveIndex(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                setOpen(true);
                setActiveIndex((index) =>
                  Math.max(0, Math.min(filtered.length - 1, index + 1)),
                );
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                setActiveIndex((index) => Math.max(0, index - 1));
              }
              if (event.key === "Enter" && open && filtered[activeIndex]) {
                event.preventDefault();
                choose(filtered[activeIndex]);
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setOpen(false);
                setSearch(null);
              }
            }}
          />
          {optional && value && !disabled ? (
            <button
              type="button"
              className="routing-combobox-clear"
              onClick={() => onChange("")}
              aria-label={t("tenant.group.routing.clear", {
                field: fieldLabel,
              })}
            >
              ×
            </button>
          ) : null}
        </span>
        {open && !disabled ? (
          <div
            id={listId}
            className="routing-combobox-options"
            role="listbox"
            aria-label={t("tenant.group.routing.options", {
              field: fieldLabel,
            })}
          >
            {filtered.length ? (
              filtered.map((option, index) => (
                <button
                  id={`${listId}-${option.value}`}
                  key={option.value}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={option.value === value}
                  aria-disabled={option.disabled || undefined}
                  className={index === activeIndex ? "is-active" : undefined}
                  disabled={option.disabled}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => choose(option)}
                >
                  <span>
                    <bdi dir="auto">{option.label}</bdi>
                  </span>
                  <small>
                    {option.description ?? t("tenant.group.routing.available")}
                  </small>
                </button>
              ))
            ) : (
              <p role="status">{t("tenant.group.routing.noMatches")}</p>
            )}
          </div>
        ) : null}
      </div>
      {error ? (
        <small className="field-error" id={`${id}-error`}>
          {error}
        </small>
      ) : null}
    </div>
  );
}
