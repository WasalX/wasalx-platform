"use client";

import { useRef, useState } from "react";
import {
  operatorFailureMessage,
  operatorLocalFailure,
} from "../../lib/operator-ui.ts";
import {
  WORKSPACE_LOGO_MAX_BYTES,
  WORKSPACE_LOGO_SIZE,
} from "../../packages/core/src/workspace-logo.ts";
import { busyButton, Button } from "../design-system/primitives";
import { useI18n } from "../I18nProvider";
import { apiError } from "../tenant-ui";
import { WorkspaceAvatar } from "../WorkspaceAvatar";
import styles from "./Settings.module.css";

const LARGEST_SOURCE_BYTES = 10_000_000;
const PICTURES = "image/png,image/jpeg,image/webp";

/** Shrinks any chosen picture to one small square PNG, which also drops its hidden details, such as a location. */
async function logoImage(file: File) {
  if (
    file.size > LARGEST_SOURCE_BYTES ||
    !PICTURES.split(",").includes(file.type)
  )
    return null;
  const picture = await createImageBitmap(file).catch(() => null);
  if (!picture) return null;
  const canvas = document.createElement("canvas");
  canvas.width = WORKSPACE_LOGO_SIZE;
  canvas.height = WORKSPACE_LOGO_SIZE;
  const context = canvas.getContext("2d");
  if (!context) return null;
  const scale = WORKSPACE_LOGO_SIZE / Math.max(picture.width, picture.height);
  const width = Math.max(1, picture.width * scale);
  const height = Math.max(1, picture.height * scale);
  context.imageSmoothingQuality = "high";
  context.drawImage(
    picture,
    (WORKSPACE_LOGO_SIZE - width) / 2,
    (WORKSPACE_LOGO_SIZE - height) / 2,
    width,
    height,
  );
  picture.close();
  const image = canvas.toDataURL("image/png").split(",")[1] ?? "";
  return image && image.length <= (WORKSPACE_LOGO_MAX_BYTES / 3) * 4
    ? image
    : null;
}

/** The logo saves on its own, apart from the form around it. */
export function WorkspaceLogo({
  name,
  accent,
  logo,
  editable,
  mutationHeaders,
  changed,
}: {
  name: string;
  accent: string;
  logo: string | null;
  editable: boolean;
  mutationHeaders: Record<string, string>;
  changed: (logo: string | null) => void;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const change = async (file: File | null) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const image = file ? await logoImage(file) : null;
      if (file && !image)
        throw operatorLocalFailure(t("tenant.settings.general.logoInvalid"));
      const response = await fetch("/api/workspace-logo", {
        method: image ? "PUT" : "DELETE",
        headers: mutationHeaders,
        body: image ? JSON.stringify({ image }) : undefined,
      });
      if (!response.ok) throw operatorLocalFailure(await apiError(response));
      const saved = (await response.json()) as { logo_sha256: string | null };
      setNotice(
        t(
          saved.logo_sha256
            ? "tenant.settings.general.logoSaved"
            : "tenant.settings.general.logoRemoved",
        ),
      );
      changed(saved.logo_sha256);
    } catch (problem) {
      setError(
        operatorFailureMessage(problem, t("tenant.settings.errors.save")),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.fact}>
      <span id="workspace-logo-label">{t("tenant.settings.general.logo")}</span>
      <div
        className={styles.logo}
        role="group"
        aria-labelledby="workspace-logo-label"
      >
        <WorkspaceAvatar name={name} accent={accent} logo={logo} />
        {editable ? (
          <>
            <input
              ref={input}
              type="file"
              hidden
              accept={PICTURES}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void change(file);
              }}
            />
            <Button
              type="button"
              disabled={busy}
              {...busyButton(busy)}
              aria-describedby="workspace-logo-help"
              onClick={() => input.current?.click()}
            >
              {t(
                logo
                  ? "tenant.settings.general.logoReplace"
                  : "tenant.settings.general.logoChoose",
              )}
            </Button>
            {logo ? (
              <Button
                type="button"
                disabled={busy}
                {...busyButton(busy)}
                onClick={() => void change(null)}
              >
                {t("tenant.settings.general.logoRemove")}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {editable ? (
        <small id="workspace-logo-help" className={styles.factHelp}>
          {t("tenant.settings.general.logoHelp")}
        </small>
      ) : null}
      {error ? (
        <small
          className={`${styles.factHelp} ${styles.logoError}`}
          role="alert"
        >
          {error}
        </small>
      ) : null}
      <small className={styles.factHelp} role="status">
        {notice}
      </small>
    </div>
  );
}
