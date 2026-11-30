#!/usr/bin/env bash

promotion_exit() {
  local status="$1" result=0
  trap - EXIT
  test "$status" != 0 || return 0
  disk generation-accepted "$RUN" || result=$?
  # Once acceptance is durable, recovery must re-prove that generation.
  test "$result" = 1 || exit "$status"
  recover_previous "$ROLLBACK_KEPT"
  finish_dev_step "$STATE"
  exit "$status"
}

promote_generation() {
  local dropin_hash
  trap 'promotion_exit "$?"' EXIT
  # Interrupted promotion is recovered to the previous generation first.
  test ! -e "$PROMOTION"
  if test "$(value MainPID)" -ne 0; then
    step overlay-guard-and-held guest_phase prove
  fi
  stop_overlay
  overlay_floor
  step prepare-generation disk prepare-generation "$OVERLAY" "$RUN" "$STATE/overlay-retain.json"
  step generation-preboot disk verify-generation "$RUN"
  step generation-definition promotion_definition install
  systemctl daemon-reload
  test "$(value NeedDaemonReload)" = no
  step generation-boot boot "$NEXT_DRIVE"
  step generation-guard guest_phase prove
  step generation-health guest_phase smoke "$REV"
  dropin_hash="$(promotion_definition hash)"
  check_hash "$dropin_hash" "$DROPIN"
  check_drive "$NEXT_DRIVE"
  step generation-accept disk accept-generation "$RUN" "$REV" "$dropin_hash"
  trap - EXIT
}
