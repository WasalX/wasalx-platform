#!/usr/bin/env bash
set -euo pipefail

if [[ "$IMAGE" != production-prometheus ]]; then
  exec "$@"
fi

: "${PROMETHEUS_PUBLICATION_DEADLINE:?Prometheus publication deadline is required}"
read -r uptime _ < /proc/uptime
now=${uptime%%.*}
remaining=$((PROMETHEUS_PUBLICATION_DEADLINE - now))
if ((remaining <= 0)); then
  echo "::error::Prometheus publication deadline has expired." >&2
  exit 124
fi
timeout --verbose --kill-after=5s "${remaining}s" "$@"
