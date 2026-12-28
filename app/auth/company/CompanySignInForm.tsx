"use client";
import { busyButton } from "../../design-system/primitives";

import { useRef, useState, type FormEvent } from "react";
import {
  INVITATION_EMAIL_MAX_LENGTH,
  invitationEmailValid,
  normalizeInvitationEmail,
} from "../../../packages/core/src/operator-field-rules.ts";
import styles from "../../EntryPage.module.css";

type Copy = Record<
  | "title"
  | "detail"
  | "email"
  | "emailError"
  | "notFound"
  | "rateLimited"
  | "failed"
  | "submit"
  | "submitting"
  | "own",
  string
>;

export function CompanySignInForm({ copy }: { copy: Copy }) {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const reject = (message: string) => {
    setError(message);
    setBusy(false);
    input.current?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!invitationEmailValid(normalizeInvitationEmail(email)))
      return reject(copy.emailError);
    setError(undefined);
    setBusy(true);
    try {
      const response = await fetch("/api/sign-in/company", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ email }),
        credentials: "same-origin",
      });
      const result = (await response.json()) as { authorizeUrl?: string };
      if (response.ok && result.authorizeUrl) {
        // Stay busy: the browser is leaving this page.
        window.location.assign(result.authorizeUrl);
        return;
      }
      reject(
        response.status === 404
          ? copy.notFound
          : response.status === 400
            ? copy.emailError
            : response.status === 429
              ? copy.rateLimited
              : copy.failed,
      );
    } catch {
      reject(copy.failed);
    }
  };

  return (
    <section className={styles.panel}>
      <h1>{copy.title}</h1>
      <p>{copy.detail}</p>
      <form className={styles.form} onSubmit={submit} noValidate>
        <div className={styles.field}>
          <label htmlFor="company-email">{copy.email}</label>
          <input
            id="company-email"
            ref={input}
            type="email"
            name="email"
            autoComplete="username"
            dir="ltr"
            maxLength={INVITATION_EMAIL_MAX_LENGTH}
            required
            value={email}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? "company-email-error" : undefined}
            onChange={(event) => {
              setEmail(event.target.value);
              setError(undefined);
            }}
          />
          {error ? (
            <small
              className="field-error"
              id="company-email-error"
              role="alert"
            >
              {error}
            </small>
          ) : null}
        </div>
        <button
          className="wx-button wx-button-primary"
          type="submit"
          aria-busy={busy || undefined}
          disabled={busy}
          {...busyButton(busy)}
        >
          {busy ? copy.submitting : copy.submit}
        </button>
      </form>
      <a className="wx-button" href="/auth/login?return_to=/app">
        {copy.own}
      </a>
    </section>
  );
}
