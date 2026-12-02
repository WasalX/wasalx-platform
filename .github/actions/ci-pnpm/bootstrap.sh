#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

run_phase() {
  local phase=$1 limit=$2 status
  shift 2
  printf 'pnpm bootstrap: %s (limit %s)\n' "$phase" "$limit" >&2
  # Tool errors can include registry connection details.
  timeout --kill-after=2s "$limit" "$@" 2>/dev/null || {
    status=$?
    printf '::error::Could not %s (exit %s)\n' "$phase" "$status" >&2
    return "$status"
  }
}

run_phase 'enable Corepack shims' 5s corepack enable >/dev/null
run_phase 'install the pinned manager' 20s corepack install >/dev/null
run_phase 'resolve the pnpm store' 10s pnpm store path --silent
