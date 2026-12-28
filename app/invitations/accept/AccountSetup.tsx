"use client";
import { busyButton } from "../../design-system/primitives";

import { useRef, useState, type FormEvent } from "react";
import {
  ACCOUNT_PASSWORD_LENGTH,
  PERSON_NAME_MAX_LENGTH,
  accountPasswordProblem,
  personNameProblem,
} from "../../../packages/core/src/operator-field-rules.ts";
import styles from "../../EntryPage.module.css";

export type InvitedAccount = {
  email: string;
  name: string | null;
  workspace: string;
};

export type AccountSetupCopy = {
  title: string;
  detail: string;
  email: string;
  firstName: string;
  lastName: string;
  nameError: string;
  password: string;
  passwordHelp: string;
  passwordError: string;
  showPassword: string;
  next: string;
  submit: string;
  submitting: string;
  failed: string;
};

type Destination = { authorizeUrl?: string; resultUrl?: string };
type FieldName = "firstName" | "lastName" | "password";

export function AccountSetup({
  account,
  copy,
  token,
  onContinue,
}: {
  account: InvitedAccount;
  copy: AccountSetupCopy;
  token: string;
  onContinue: (destination: Destination) => void;
}) {
  const [invitedFirst = "", ...invitedLast] = (account.name ?? "")
    .trim()
    .split(/\s+/u);
  const [values, setValues] = useState({
    firstName: invitedFirst,
    lastName: invitedLast.join(" "),
    password: "",
  });
  const [errors, setErrors] = useState<Partial<Record<FieldName, string>>>({});
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  const reject = (next: Partial<Record<FieldName, string>>) => {
    setErrors(next);
    requestAnimationFrame(() =>
      form.current
        ?.querySelector<HTMLElement>('[aria-invalid="true"]')
        ?.focus(),
    );
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setFailed(false);
    const problems: Partial<Record<FieldName, string>> = {
      ...(personNameProblem(values.firstName)
        ? { firstName: copy.nameError }
        : {}),
      ...(personNameProblem(values.lastName)
        ? { lastName: copy.nameError }
        : {}),
      ...(accountPasswordProblem(values.password)
        ? { password: copy.passwordError }
        : {}),
    };
    if (Object.keys(problems).length > 0) return reject(problems);
    setErrors({});
    setBusy(true);
    try {
      const response = await fetch("/api/invitations/accept/account", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ token, ...values }),
        credentials: "same-origin",
      });
      const result = (await response.json()) as Destination & { code?: string };
      if (response.ok && (result.authorizeUrl || result.resultUrl)) {
        // Stay busy: the browser is leaving this page.
        onContinue(result);
        return;
      }
      if (result.code === "ACCOUNT_PASSWORD_INVALID")
        reject({ password: copy.passwordError });
      else if (result.code === "ACCOUNT_NAME_INVALID")
        reject({ firstName: copy.nameError, lastName: copy.nameError });
      else setFailed(true);
    } catch {
      setFailed(true);
    }
    setBusy(false);
  };

  const field = (name: FieldName) => ({
    id: `invitation-${name}`,
    name,
    value: values[name],
    required: true,
    "aria-invalid": errors[name] ? (true as const) : undefined,
    onChange: (event: { target: { value: string } }) => {
      const { value } = event.target;
      setValues((current) => ({ ...current, [name]: value }));
      setErrors((current) => ({ ...current, [name]: undefined }));
    },
  });
  const error = (name: FieldName) =>
    errors[name] ? (
      <small className="field-error" id={`invitation-${name}-error`}>
        {errors[name]}
      </small>
    ) : null;

  return (
    <section className={styles.panel}>
      <h1>{copy.title.replace("{workspace}", () => account.workspace)}</h1>
      <p>{copy.detail}</p>
      <form className={styles.form} ref={form} onSubmit={submit} noValidate>
        <div className={styles.field}>
          <label htmlFor="invitation-email">{copy.email}</label>
          <input
            id="invitation-email"
            type="email"
            name="username"
            autoComplete="username"
            dir="ltr"
            readOnly
            value={account.email}
          />
        </div>
        <div className={styles.field}>
          <label htmlFor="invitation-firstName">{copy.firstName}</label>
          <input
            {...field("firstName")}
            autoComplete="given-name"
            maxLength={PERSON_NAME_MAX_LENGTH}
            aria-describedby={
              errors.firstName ? "invitation-firstName-error" : undefined
            }
          />
          {error("firstName")}
        </div>
        <div className={styles.field}>
          <label htmlFor="invitation-lastName">{copy.lastName}</label>
          <input
            {...field("lastName")}
            autoComplete="family-name"
            maxLength={PERSON_NAME_MAX_LENGTH}
            aria-describedby={
              errors.lastName ? "invitation-lastName-error" : undefined
            }
          />
          {error("lastName")}
        </div>
        <div className={styles.field}>
          <label htmlFor="invitation-password">{copy.password}</label>
          <input
            {...field("password")}
            type={visible ? "text" : "password"}
            autoComplete="new-password"
            dir="ltr"
            maxLength={ACCOUNT_PASSWORD_LENGTH.max}
            aria-describedby={
              errors.password
                ? "invitation-password-error"
                : "invitation-password-help"
            }
          />
          {error("password") ?? (
            <small id="invitation-password-help">{copy.passwordHelp}</small>
          )}
          <label className={styles.check}>
            <input
              type="checkbox"
              checked={visible}
              onChange={(event) => setVisible(event.target.checked)}
            />
            {copy.showPassword}
          </label>
        </div>
        {failed ? (
          <p className={styles.alert} role="alert">
            {copy.failed}
          </p>
        ) : null}
        <button
          className="wx-button wx-button-primary"
          type="submit"
          disabled={busy}
          {...busyButton(busy)}
        >
          {busy ? copy.submitting : copy.submit}
        </button>
        <small>{copy.next}</small>
      </form>
    </section>
  );
}
