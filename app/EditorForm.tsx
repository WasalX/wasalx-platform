"use client";

import {
  cloneElement,
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type AriaAttributes,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import { formatNumber } from "../lib/i18n/format";
import { hasCredentialQueryParameter } from "../packages/core/src/client-routing";
import { hasControlCharacters } from "../packages/core/src/operator-field-rules.ts";
import { useI18n } from "./I18nProvider";

const SubmitAttempt = createContext(0);

export function focusFirstInvalidField(
  root: HTMLFormElement,
  onRevealInvalid?: (field: HTMLElement) => void,
) {
  const first = root.querySelector<HTMLElement>(
    ':is(input,textarea,select):enabled:is(:invalid,[aria-invalid="true"])',
  );
  if (!first) return null;
  if (onRevealInvalid) flushSync(() => onRevealInvalid(first));
  let parent: HTMLElement | null = first.parentElement;
  while (parent) {
    if (parent instanceof HTMLDetailsElement && !parent.open)
      parent.open = true;
    parent = parent.parentElement;
  }
  first.focus();
  return first;
}

export function EditorForm({
  onSubmit,
  onRevealInvalid,
  children,
  ...props
}: ComponentPropsWithoutRef<"form"> & {
  onRevealInvalid?: (field: HTMLElement) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  return (
    <form
      {...props}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        const form = event.currentTarget;
        // Commit the descriptions before focus, including on a repeated save.
        flushSync(() => setAttempt((previous) => previous + 1));
        if (focusFirstInvalidField(form, onRevealInvalid)) return;
        onSubmit?.(event);
      }}
    >
      <SubmitAttempt.Provider value={attempt}>
        {children}
      </SubmitAttempt.Provider>
    </form>
  );
}

type Control = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

function fieldError(
  field: Control,
  { t, locale }: ReturnType<typeof useI18n>,
  formatError?: string,
) {
  if (!field.willValidate) return null;
  const { value, validity } = field;
  if (field instanceof HTMLSelectElement)
    return validity.valid ? null : t("automation.fields.choose");
  if (field instanceof HTMLInputElement && field.type === "number") {
    if (validity.valid) return null;
    const range = {
      min: formatNumber(Number(field.min), locale),
      max: formatNumber(Number(field.max), locale),
    };
    if (field.step === "any") return t("automation.fields.range", range);
    if (Number(field.step) > 1)
      return t("automation.fields.increment", {
        ...range,
        step: formatNumber(Number(field.step), locale),
      });
    return t("automation.fields.integer", range);
  }
  if (field.required && !value.trim()) return t("automation.fields.enter");
  if (field.type === "url") {
    if (!validity.valid || !URL.canParse(value))
      return t("automation.fields.https");
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.hash ||
      hasCredentialQueryParameter(url) ||
      url.href.length > 2048
    )
      return t("automation.fields.https");
  }
  if (value !== value.trim()) return t("automation.fields.trim");
  if (hasControlCharacters(value, true))
    return t("common.forms.controlCharacters");
  if (field.maxLength > 0 && [...value].length > field.maxLength)
    return t("common.forms.tooLong", {
      max: formatNumber(field.maxLength, locale),
    });
  return validity.valid
    ? null
    : (formatError ?? t("automation.fields.identifier"));
}

type FieldProps = AriaAttributes & {
  id?: string;
  required?: boolean;
  readOnly?: boolean;
  ref?: Ref<Control>;
};

export function EditorField({
  label,
  labelClassName,
  children,
  className,
  help,
  problem,
  formatError,
  immediateError,
}: {
  label: string;
  labelClassName?: string;
  children: ReactElement<FieldProps>;
  className?: string;
  help?: string;
  problem?: string | null;
  immediateError?: string | null;
  formatError?: string;
}) {
  const i18n = useI18n();
  const attempt = useContext(SubmitAttempt);
  const control = useRef<Control>(null);
  const generatedId = useId();
  const id = children.props.id ?? generatedId;
  const [constraintError, setError] = useState<string | null>(null);
  const error =
    immediateError ?? (attempt ? (problem ?? constraintError) : null);
  // Read the browser's constraint flags after React updates the controlled value
  // and options. Never ask the browser to display its own localized message.
  useLayoutEffect(() => {
    if (attempt && control.current)
      setError(fieldError(control.current, i18n, formatError));
  }, [attempt, children, formatError, i18n]);
  const invalid = children.props["aria-invalid"];
  const showHelpAsError = Boolean(attempt && invalid === true && !error);
  const description = [
    error && `${id}-error`,
    help ? `${id}-help` : children.props["aria-describedby"],
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <label className={className} htmlFor={id}>
      <span className={labelClassName}>
        <span id={`${id}-label`}>{label}</span>
        {children.props.required && !children.props.readOnly ? (
          <>
            {" "}
            <span aria-hidden="true">{i18n.t("common.forms.required")}</span>
          </>
        ) : null}
      </span>
      {cloneElement(children, {
        id,
        ref: control,
        "aria-labelledby": `${id}-label`,
        "aria-invalid": error ? true : invalid,
        "aria-describedby": description || undefined,
      })}
      {error ? (
        <small className="field-error" id={`${id}-error`}>
          {error}
        </small>
      ) : null}
      {help ? (
        <small
          id={`${id}-help`}
          className={showHelpAsError ? "field-error" : undefined}
        >
          {help}
        </small>
      ) : null}
    </label>
  );
}
