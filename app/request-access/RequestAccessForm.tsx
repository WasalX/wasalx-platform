"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Locale } from "../../lib/i18n/locales.ts";
import type { PublicMessages } from "../../lib/i18n/messages/public.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import {
  ACCESS_REQUEST_LIMITS,
  ACCESS_REQUEST_TEAM_SIZES,
  parseAccessRequest,
  type AccessRequestField,
} from "../../packages/core/src/access-request.ts";
import styles from "../public-pages/public-pages.module.css";

const textFields = [
  { name: "fullName", type: "text", autoComplete: "name" },
  { name: "email", type: "email", autoComplete: "email" },
  { name: "organization", type: "text", autoComplete: "organization" },
] as const;

export function RequestAccessForm({
  locale,
  copy,
  contactEmail,
}: {
  locale: Locale;
  copy: PublicMessages;
  contactEmail: string;
}) {
  const t = createTranslator(copy);
  const [invalid, setInvalid] = useState<readonly AccessRequestField[]>([]);
  const [failure, setFailure] = useState<"limit" | "failed">();
  const [progress, setProgress] = useState<"editing" | "sending" | "done">(
    "editing",
  );
  const form = useRef<HTMLFormElement>(null);
  const done = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (progress === "done") done.current?.focus();
  }, [progress]);

  function showInvalid(fields: readonly AccessRequestField[]) {
    setInvalid(fields);
    const first = [...(form.current?.elements ?? [])].find((element) =>
      fields.includes(element.getAttribute("name") as AccessRequestField),
    );
    if (first instanceof HTMLElement) first.focus();
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const { website, ...input } = Object.fromEntries(
      new FormData(event.currentTarget),
    );
    setFailure(undefined);
    const parsed = parseAccessRequest({ ...input, locale });
    if (!parsed.ok) return showInvalid(parsed.invalid);
    setInvalid([]);
    setProgress("sending");
    try {
      const response = await fetch("/api/access-requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...parsed.request, website }),
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status === 202) return setProgress("done");
      setFailure(response.status === 429 ? "limit" : "failed");
    } catch {
      setFailure("failed");
    }
    setProgress("editing");
  }

  if (progress === "done")
    return (
      <section className={styles.done}>
        <h2 ref={done} tabIndex={-1}>
          {t("public.request.done")}
        </h2>
        <p>{t("public.request.doneDetail")}</p>
        <Link href="/">{t("public.request.home")}</Link>
      </section>
    );

  const field = (name: AccessRequestField) => ({
    id: `request-${name}`,
    name,
    "aria-invalid": invalid.includes(name) || undefined,
    "aria-describedby": invalid.includes(name)
      ? `request-${name}-error`
      : undefined,
  });
  const error = (name: AccessRequestField) =>
    invalid.includes(name) ? (
      <span className={styles["field-error"]} id={`request-${name}-error`}>
        {t(`public.request.invalid.${name}`)}
      </span>
    ) : null;

  return (
    <form className={styles.form} ref={form} onSubmit={submit} noValidate>
      {textFields.map(({ name, type, autoComplete }) => (
        <div key={name}>
          <label htmlFor={`request-${name}`}>
            {t(`public.request.${name}`)}
          </label>
          <input
            {...field(name)}
            type={type}
            autoComplete={autoComplete}
            maxLength={ACCESS_REQUEST_LIMITS[name]}
            dir={name === "email" ? "ltr" : "auto"}
            required
          />
          {error(name)}
        </div>
      ))}
      <div>
        <label htmlFor="request-teamSize">{t("public.request.teamSize")}</label>
        <select {...field("teamSize")} defaultValue="" required>
          <option value="" disabled>
            {t("public.request.teamSizeChoose")}
          </option>
          {ACCESS_REQUEST_TEAM_SIZES.map((size) => (
            <option key={size} value={size}>
              {t(`public.request.teamSize.${size}`)}
            </option>
          ))}
        </select>
        {error("teamSize")}
      </div>
      <div>
        <label htmlFor="request-message">{t("public.request.message")}</label>
        <textarea
          {...field("message")}
          rows={5}
          maxLength={ACCESS_REQUEST_LIMITS.message}
          dir="auto"
        />
        {error("message")}
      </div>
      <input
        className={styles.trap}
        name="website"
        type="text"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
      />
      <p className={styles.meta}>
        {t("public.request.privacy")}{" "}
        <Link href="/privacy">{t("public.request.privacyLink")}</Link>
      </p>
      {failure ? (
        <p className={styles["form-error"]} role="alert">
          {t(`public.request.${failure}`, { email: contactEmail })}
        </p>
      ) : null}
      <button
        className="wx-button wx-button-primary"
        type="submit"
        disabled={progress === "sending"}
      >
        {t(
          progress === "sending"
            ? "public.request.submitting"
            : "public.request.submit",
        )}
      </button>
    </form>
  );
}
