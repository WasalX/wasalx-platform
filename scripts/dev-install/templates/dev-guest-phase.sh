#!/usr/bin/env bash
set -euo pipefail
umask 077
phase="$1"
state="$2"
# shellcheck source=/dev/null
source "$state/host.env"
# shellcheck source=/dev/null
source "$state/dev-step-lock.sh"
hold_dev_step_lock "$(cat "$state/run-id")" "guest-$phase"
P="$STAGING"
ssh_guest=(ssh -F /dev/null -T -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o "UserKnownHostsFile=$GUEST_KNOWN_HOSTS" -o ConnectTimeout=12 -i "$GUEST_KEY"
  -p "$GUEST_PORT" "$GUEST_USER@$GUEST_ADDRESS")
stamp() { printf 'GUEST_STEP name=%s event=%s at=%s\n' "$1" "$2" "$(date -u +%FT%TZ)"; }
ready_and_guard() {
  local deadline payload
  stamp ssh-ready start
  deadline=$((SECONDS+180))
  until "${ssh_guest[@]}" true </dev/null >/dev/null 2>&1; do
    test "$SECONDS" -lt "$deadline" || exit 75
    sleep 5
  done
  test "$("${ssh_guest[@]}" hostname </dev/null)" = "$GUEST_HOSTNAME"
  stamp ssh-ready pass
  stamp guard start
  payload="$(base64 -w0 -- "$P/guard-closed.py")"
  "${ssh_guest[@]}" "printf %s '$payload' | base64 -d | sudo -n env WASALX_INSTALL_EXPECTED_HOSTNAME=$GUEST_HOSTNAME WASALX_DEV_REVIEW_ORIGIN_SUFFIX=$REVIEW_SUFFIX python3 -B" \
    </dev/null | grep -Fx 'GUARD_AND_CLOSED=PASS'
  stamp guard pass
  stamp docker-ready start
  deadline=$((SECONDS+300))
  until "${ssh_guest[@]}" 'sudo -n docker info --format "{{.ServerVersion}}"' </dev/null >/dev/null 2>&1; do
    test "$SECONDS" -lt "$deadline" || exit 75
    sleep 5
  done
  stamp docker-ready pass
}
keycloak_bootstrap_binding() {
  local marker binding keycloak_id bootstrap_id rows project target_row bootstrap_row
  local id actual_project service status exit_code started_at network mode
  binding='^KEYCLOAK_BOOTSTRAP_NETWORK=PASS keycloak=([a-f0-9]{64}) bootstrap=([a-f0-9]{64})$'
  marker="$(grep '^KEYCLOAK_BOOTSTRAP_NETWORK=' "$1")" || return 75
  [[ "$marker" =~ $binding ]] || return 75
  keycloak_id="${BASH_REMATCH[1]}"
  bootstrap_id="${BASH_REMATCH[2]}"
  local format='{{.Id}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}} {{.State.Status}} {{.State.ExitCode}} {{.State.StartedAt}} {{.HostConfig.NetworkMode}}{{range .Config.Env}}{{if eq . "WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing"}} preserve-existing{{end}}{{end}}'
  rows="$("${ssh_guest[@]}" "sudo -n docker inspect --type container --format '$format' $keycloak_id $bootstrap_id" </dev/null)" || return 75
  target_row="${rows%%$'\n'*}"
  bootstrap_row="${rows#*$'\n'}"
  [[ "$target_row" =~ ^${keycloak_id}\ ([a-z0-9][a-z0-9_-]*)\ keycloak\ running\ 0\ [^[:space:]]+\ [^[:space:]]+$ ]] || return 75
  project="${BASH_REMATCH[1]}"
  [[ "$bootstrap_row" != *$'\n'* ]] || return 75
  read -r id actual_project service status exit_code started_at network mode <<<"$bootstrap_row"
  [[ "$id" == "$bootstrap_id" && "$actual_project" == "$project" && "$service" == keycloak-bootstrap &&
     "$network" == "container:$keycloak_id" &&
     "$started_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$ ]] || return 75
  case "$2" in
    before)
      [[ "$status" == created || "$status" == exited ]] || return 75
      ;;
    reused)
      [[ "$status" == exited && "$exit_code" == 0 ]] || return 75
      ;;
    recreated)
      [[ "$status" == exited && "$exit_code" == 0 && "$mode" == preserve-existing ]] || return 75
      ;;
    *) return 75 ;;
  esac
  printf '%s %s %s\n' "$keycloak_id" "$bootstrap_id" "$started_at"
}
bootstrap_mode='WASALX_KEYCLOAK_BOOTSTRAP_MODE=preserve-existing'
case "$phase" in
prove|preflight)
  ready_and_guard
  stamp held-readback start
  payload="$(base64 -w0 -- "$P/old-held-readback.py")"
  "${ssh_guest[@]}" "printf %s '$payload' | base64 -d | sudo -n python3 -I -B -" </dev/null
  stamp held-readback pass
  if [ "$phase" = preflight ]; then
    bash "$P/transfer.sh" checkout | tee "$state/transfer-checkout.log"
    grep -Fqx 'GUEST_CHECKOUT=PASS exact_commit_tree_clean=true' "$state/transfer-checkout.log"
    "${ssh_guest[@]}" "sudo -n env $bootstrap_mode /usr/bin/python3 -I -B $GUEST_RUN_SCRIPT --preflight" \
      </dev/null | tee "$state/guest-preflight.log"
    test "$(grep -Fxc 'NATIVE_PREFLIGHT=PASS stock_bind_mount_readability=true running_dev_state=true' "$state/guest-preflight.log")" -eq 1 ||
      { echo 'Native preflight must produce exactly one success line.' >&2; exit 75; }
    keycloak_bootstrap_binding "$state/guest-preflight.log" before >/dev/null ||
      { echo 'Keycloak bootstrap does not target the current Keycloak container.' >&2; exit 75; }
  fi
  ;;
install)
  ready_and_guard
  before_binding="$(keycloak_bootstrap_binding "$state/guest-preflight.log" before)" ||
    { echo 'Keycloak bootstrap does not target the current Keycloak container.' >&2; exit 75; }
  read -r keycloak_id previous_bootstrap _ <<<"$before_binding"
  bash "$P/transfer.sh" install | tee "$state/transfer.log"
  "${ssh_guest[@]}" "sudo -n env $bootstrap_mode WASALX_KEYCLOAK_EXPECTED_CONTAINER_ID=$keycloak_id /usr/bin/python3 -I -B $GUEST_RUN_SCRIPT" \
    </dev/null | tee "$state/guest-signed.log"
  recreated="$(grep -Ex 'BOOTSTRAP_RECREATE=PASS services=(none|keycloak-bootstrap|zammad-runtime-bootstrap|keycloak-bootstrap,zammad-runtime-bootstrap)' "$state/guest-signed.log")"
  [[ "$recreated" != *$'\n'* ]] || exit 75
  if [[ "$recreated" == *keycloak-bootstrap* ]]; then
    binding="$(keycloak_bootstrap_binding "$state/guest-signed.log" recreated)" &&
      read -r bound_keycloak bound_bootstrap _ <<<"$binding" &&
      [[ "$bound_keycloak" == "$keycloak_id" && "$bound_bootstrap" != "$previous_bootstrap" ]] ||
      { echo 'Keycloak bootstrap recreation failed to prove preserve-existing exit 0.' >&2; exit 75; }
  else
    binding="$(keycloak_bootstrap_binding "$state/guest-signed.log" reused)" &&
      [[ "$binding" == "$before_binding" ]] ||
      { echo 'Keycloak bootstrap reuse failed to prove exit 0 and unchanged binding.' >&2; exit 75; }
  fi
  grep -Fqx 'BOOTSTRAP_NON_EFFECTS=PASS unchanged_ids_and_started_at=3' "$state/guest-signed.log"
  grep -Fqx 'GUEST_HELD_INSTALL=PASS both_shipped_fences=PASS mailer=no/0/max1 release=HELD' "$state/guest-signed.log"
  ;;
smoke|baseline)
  expected="${3:-}"
  if [[ "$phase" == baseline || -n "$expected" ]]; then
    [[ "$expected" =~ ^[a-f0-9]{40}$ ]]
    ready_and_guard
  fi
  /usr/bin/python3 -I -B "$state/probe-up.py" | tee "$state/portal-readiness.log"
  grep -Fqx 'PORTAL_HTTPS_READY=PASS' "$state/portal-readiness.log"
  stamp held-readback start
  payload="$(base64 -w0 -- "$P/old-held-readback.py")"
  never_started=0
  if [[ "$phase" == smoke ]]; then never_started=1; fi
  "${ssh_guest[@]}" "printf %s '$payload' | base64 -d | sudo -n env EXPECT_NEVER_STARTED=$never_started EXPECTED_DEV_COMMIT=$expected python3 -I -B -" </dev/null
  stamp held-readback pass
  ;;
*) exit 75 ;;
esac
finish_dev_step "$state"
