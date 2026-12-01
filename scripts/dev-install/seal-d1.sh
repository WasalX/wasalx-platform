#!/usr/bin/env bash
set -euo pipefail
umask 077

kit="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
digest="$(/usr/bin/python3 -I -B "$kit/seal-install.py" "$@" --admit-d1-environment)"
[[ "$digest" =~ ^[a-f0-9]{64}$ ]] || {
  echo HOLD_DEV_DRIVER_GUEST_ENV >&2
  exit 75
}
# shellcheck source=/dev/null
source "$kit/templates/dev-step-lock.sh"
dev_step_flock
exec /usr/bin/python3 -I -B "$kit/seal-install.py" "$@" --env-sha256 "$digest"
