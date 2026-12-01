#!/usr/bin/env bash
set -euo pipefail
umask 077

action="$1"
STATE="$2"
export DEV_NATIVE_PREVIOUS="$3"
[[ "$action" == install || "$action" == recover ]]
[[ "$DEV_NATIVE_PREVIOUS" =~ ^[a-f0-9]{40}$ ]]
test "$(stat -c '%F:%u:%a' -- "$STATE")" = directory:0:700
(cd "$STATE" && sha256sum --check --strict --quiet SHA256SUMS)
# shellcheck source=/dev/null
source "$STATE/host.env"
# shellcheck source=/dev/null
source "$STATE/dev-step-lock.sh"
run="$(cat "$STATE/run-id")"
[[ "$run" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
export LEASE_UNIT="$LEASE_PREFIX-native-$action-$run.service"
unset DEV_STEP_CLAIM

install_environment() {
  local receipt
  if receipt=$(/usr/bin/python3 -I -B "$STATE/native-driver.py" --check-environment "$STATE" --target dev); then
    return
  fi
  if [[ "$receipt" == DEV_DEPLOY_ENV_REFUSED ]]; then
    exit 22
  fi
  exit 75
}

if [[ $# == 3 ]]; then
  "$ENGINE_FREE" "$ENGINE_RUN"
  runtime="$(/usr/bin/python3 -I -B "$STATE/host-maintenance.py" lease-runtime rollback)"
  if [[ "$action" == install ]]; then
    promotion="$(/usr/bin/python3 -I -B "$STATE/host-maintenance.py" lease-runtime commit)"
    runtime="$((INSTALL_SECONDS + promotion))"
  fi
  [[ "$runtime" -gt 0 && "$runtime" -lt 57600 ]] || {
    echo HOLD_LEASE_RUNTIME
    exit 75
  }
  if [[ "$action" == install ]]; then
    install_environment
  fi
  exec systemd-run --unit="$LEASE_UNIT" --wait --pipe --collect --quiet \
    -p CPUQuota=800% -p MemoryMax=8G -p MemorySwapMax=0 -p CPUWeight=10 -p IOWeight=10 \
    -p Nice=19 -p IOSchedulingClass=idle -p UMask=0077 -p RuntimeMaxSec="$runtime" \
    -p TimeoutStopSec=30 -p KillMode=control-group \
    /bin/bash "$STATE/native-cycle.sh" "$action" "$STATE" "$DEV_NATIVE_PREVIOUS" --lease
fi
[[ $# == 4 && "$4" == --lease ]]
grep -Fqx "0::/system.slice/$LEASE_UNIT" /proc/self/cgroup
if [[ "$action" == install ]]; then
  install_environment
fi
dev_step_flock
if [[ "$action" == install ]]; then
  test ! -e "$STATE/native-started" && test ! -L "$STATE/native-started" ||
    {
      echo HOLD_DEV_INSTALL_ALREADY_STARTED
      exit 75
    }
  hold_dev_step_lock "$run" native-install
  (
    set -o noclobber
    printf '%s\n' "$run" >"$STATE/native-started"
  )
  sync "$STATE/native-started" "$STATE"
  bash "$STATE/overlay-action.sh" install "$STATE"
  bash "$STATE/overlay-action.sh" commit "$STATE"
  finish_dev_step "$STATE"
  exit 0
fi

install_unit="$LEASE_PREFIX-native-install-$run.service"
case "$(systemctl show "$install_unit" -p ActiveState --value)" in
inactive | failed) ;;
*)
  echo HOLD_DEV_STEP_BUSY
  exit 75
  ;;
esac
hold_dev_step_lock "$run" native-recover native-recovery
accepted=1
if [[ -e "$DISK_STATE/frozen-top.json" || -L "$DISK_STATE/frozen-top.json" ]]; then
  /usr/bin/python3 -I -B "$STATE/frozen-disk.py" generation-accepted "$run" || accepted=$?
  if [[ "$accepted" == 1 ]]; then
    # A non-accepted generation must still belong to the sealed baseline.
    /usr/bin/python3 -I -B "$STATE/frozen-disk.py" phase >/dev/null
  fi
fi
case "$accepted" in
0)
  bash "$STATE/overlay-action.sh" commit "$STATE"
  finish_dev_step "$STATE"
  ;;
1)
  bash "$STATE/overlay-action.sh" rollback "$STATE"
  finish_dev_step "$STATE"
  if [[ -f "$STATE/overlay-verification-armed" ]]; then exit 20; fi
  exit 21
  ;;
*)
  echo HOLD_DEV_DRIVER_GENERATION
  exit 75
  ;;
esac
