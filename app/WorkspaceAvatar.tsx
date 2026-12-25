"use client";

import { formatInitials } from "../lib/i18n/format.ts";
import { readableTextOn } from "../packages/core/src/workspace-profile.ts";
import { useI18n } from "./I18nProvider";

/** The workspace's logo, or its initials on its own color. Its name always stands beside it. */
export function WorkspaceAvatar({
  name,
  accent,
  logo,
}: {
  name: string;
  accent?: string;
  /** The saved logo's checksum, so a new logo has a new address. */
  logo?: string | null;
}) {
  const { locale } = useI18n();
  if (logo)
    return (
      <span className="workspace-avatar has-logo" aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element -- A private picture that is already small. */}
        <img src={`/api/workspace-logo?v=${logo}`} alt="" />
      </span>
    );
  const color =
    accent && /^#[0-9a-f]{6}$/iu.test(accent)
      ? { backgroundColor: accent, color: readableTextOn(accent) }
      : undefined;
  return (
    <span className="workspace-avatar" aria-hidden="true" style={color}>
      {formatInitials(name, locale) || "W"}
    </span>
  );
}
