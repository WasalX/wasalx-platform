#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

report_stderr_tail() {
  local line diagnostic previous=
  while IFS= read -r line || [[ -n "$line" ]]; do
    # Emit fixed text. Corepack can include registry URLs, keys, and credentials.
    case "$line" in
    *"Cannot find matching keyid"*) diagnostic='Corepack could not match the registry signing key' ;;
    *"Signature does not match"*) diagnostic='Corepack could not verify the registry signature' ;;
    *"ENOTFOUND"* | *"EAI_AGAIN"*) diagnostic='Registry DNS lookup failed' ;;
    *"ECONNREFUSED"* | *"ECONNRESET"* | *"ETIMEDOUT"* | *"UND_ERR_CONNECT_TIMEOUT"*) diagnostic='Registry connection failed' ;;
    *"CERT_HAS_EXPIRED"* | *"SELF_SIGNED_CERT"* | *"UNABLE_TO_VERIFY_LEAF_SIGNATURE"*) diagnostic='Registry certificate validation failed' ;;
    *"Error when performing the request"* | *"Server answered with HTTP"*) diagnostic='Registry request failed' ;;
    *"Network access disabled by the environment"*) diagnostic='Corepack network access is disabled' ;;
    *) diagnostic='[redacted]' ;;
    esac
    if [[ "$diagnostic" != "$previous" ]]; then
      printf 'pnpm bootstrap stderr: %s\n' "$diagnostic" >&2
      previous=$diagnostic
    fi
  done < <(tail -c 8192 -- "$1" | tail -n 32)
}

run_phase() (
  local phase=$1 limit=$2 status stderr_log
  shift 2
  printf 'pnpm bootstrap: %s (limit %s)\n' "$phase" "$limit" >&2
  stderr_log=$(mktemp) || return
  trap 'rm -f -- "$stderr_log"' EXIT
  timeout --kill-after=2s "$limit" "$@" 2>"$stderr_log" || {
    status=$?
    printf '::error::Could not %s (exit %s)\n' "$phase" "$status" >&2
    report_stderr_tail "$stderr_log"
    return "$status"
  }
)

run_phase 'enable Corepack shims' 5s corepack enable >/dev/null
run_phase 'install the pinned manager' 20s corepack install >/dev/null
# Keep trailing newlines visible and turn NUL bytes into another rejected character.
store=$(COREPACK_ENABLE_NETWORK=0 run_phase 'resolve the pnpm store' 10s pnpm store path --silent | tr '\000' '\r' && printf '.')
store=${store%.}
store=${store%$'\n'}
if [[ "$store" != /* || "$store" == *[$'\r\n']* ]]; then
  printf '::error::pnpm store lookup must return one absolute path.\n' >&2
  exit 1
fi
printf '%s\n' "$store"
