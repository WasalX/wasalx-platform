#!/usr/bin/env bash
set -euo pipefail
umask 077

guest="${STAGING%/*}/guest"
runner="$GUEST_RUN_SCRIPT"
support="${runner%/*}"
ssh_opts=(-F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes
  -o GlobalKnownHostsFile=/dev/null -o "UserKnownHostsFile=$GUEST_KNOWN_HOSTS"
  -o ConnectTimeout=12 -o ServerAliveInterval=5 -o ServerAliveCountMax=3 -i "$GUEST_KEY")
target="$GUEST_USER@$GUEST_ADDRESS"
ssh_guest=(ssh -n -T "${ssh_opts[@]}" -p "$GUEST_PORT" "$target")
[[ "$support" =~ ^/var/lib/wasalx-dev-install/[0-9]{8}-[0-9]{6}$ ]]
[[ "$GUEST_PACKET_SHA256" =~ ^[a-f0-9]{64}$ ]]
test "$runner" = "$support/guest-run.py"

verify_packet="echo \"$GUEST_PACKET_SHA256  SHA256SUMS\" | sha256sum --check --strict --quiet && sha256sum --check --strict --quiet SHA256SUMS"
case "$1" in
checkout)
  (
    cd "$guest"
    printf '%s  %s\n' "$GUEST_PACKET_SHA256" SHA256SUMS | sha256sum --check --strict --quiet
    sha256sum --check --strict --quiet SHA256SUMS
  )
  archive="$(mktemp --tmpdir="$STAGING" .guest.XXXXXXXXXX)"
  remote=
  cleanup_remote() {
    local upload="$remote"
    remote=
    "${ssh_guest[@]}" "rm -f -- $upload/packet.tar && rmdir -- $upload" </dev/null
  }
  cleanup() {
    local status=$?
    if [[ -n "$remote" ]] && ! cleanup_remote; then
      printf '%s\n' 'HOLD_DEV_GUEST_UPLOAD_CLEANUP' >&2
    fi
    rm -f -- "$archive" || status=75
    exit "$status"
  }
  trap cleanup EXIT
  tar -cf "$archive" -C "$guest" .
  read -r digest _ < <(sha256sum -- "$archive")
  bytes="$(stat -c %s -- "$archive")"
  incoming="$("${ssh_guest[@]}" 'umask 077; mktemp -d /tmp/wasalx-dev.XXXXXXXXXX' </dev/null)"
  [[ "$incoming" =~ ^/tmp/wasalx-dev\.[a-zA-Z0-9]{10}$ ]]
  remote="$incoming"
  timeout --foreground 1800 scp -q -P "$GUEST_PORT" "${ssh_opts[@]}" -- "$archive" "$target:$remote/packet.tar" </dev/null
  "${ssh_guest[@]}" "sudo -n bash -c '
set -euo pipefail
umask 077
root=/var/lib/wasalx-dev-install
mkdir -m 0700 -- \$root 2>/dev/null || test -d \$root
test ! -L \$root
test \"\$(stat -c %u:%a -- \$root)\" = 0:700
mkdir -m 0700 -- $support
dd if=$remote/packet.tar of=$support/packet.tar iflag=nofollow,nonblock,count_bytes count=$bytes status=none
cd $support
printf \"%s  %s\\n\" $digest packet.tar | sha256sum --check --strict --quiet
tar --extract --no-same-owner --file=packet.tar
rm -f -- packet.tar
$verify_packet
/usr/bin/python3 -I -B receive.py --sealed
' " </dev/null
  cleanup_remote
  printf '%s\n' 'GUEST_CHECKOUT=PASS exact_commit_tree_clean=true'
  ;;
install)
  "${ssh_guest[@]}" "sudo -n bash -c 'test ! -L $support && test \"\$(stat -c %u:%a -- $support)\" = 0:700 && cd $support && $verify_packet'" </dev/null
  ;;
*) exit 75 ;;
esac
