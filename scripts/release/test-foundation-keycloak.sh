#!/usr/bin/env bash
set -euo pipefail

candidate=$1
# WasalX v0.1.0-rc.2 published this image with the patched Keycloak distribution.
previous=ghcr.io/wasalx/foundation-keycloak@sha256:5439d6f046412a31dc1ff58a44fa45baeb19d167b9e6489c57844bc0e424e7fe
realm_dir=$PWD/infra/docker/full/keycloak
scratch=$(mktemp -d)
fixture=keycloak-compat-${scratch##*/}
network=$fixture
database=$fixture-db
keycloak=$fixture-server
admin_password=Ci1!$(openssl rand -hex 24)
database_password=$(openssl rand -hex 24)
provisioner_secret=$(openssl rand -hex 24)
phase=setup

cleanup() {
  local status=$?
  if ((status != 0)); then
    echo "Keycloak compatibility failed during $phase" >&2
    if docker container inspect "$keycloak" >/dev/null 2>&1; then
      docker logs --tail 200 "$keycloak" >&2 || true
    fi
  fi
  for container in "$keycloak" "$database"; do
    if docker container inspect "$container" >/dev/null 2>&1; then
      docker rm --force --volumes "$container" >/dev/null || status=1
    fi
  done
  if docker network inspect "$network" >/dev/null 2>&1; then
    docker network rm "$network" >/dev/null || status=1
  fi
  rm -r -- "$scratch" || status=1
  exit "$status"
}
trap cleanup EXIT

wait_until_ready() {
  local container=$1
  shift
  for ((attempt = 0; attempt < 60; attempt++)); do
    [[ $(docker inspect --format '{{.State.Running}}' "$container") == true ]] || return 1
    if docker exec "$container" "$@"; then
      return
    fi
    sleep 1
  done
  return 1
}

start_keycloak() {
  local image=$1 db=$2
  shift 2
  docker run --detach --init --pull never --name "$keycloak" --network "$network" \
    --env KC_DB=postgres --env "KC_DB_URL=jdbc:postgresql://keycloak-postgresql:5432/$db" \
    --env KC_DB_USERNAME=keycloak --env "KC_DB_PASSWORD=$database_password" \
    --env KC_BOOTSTRAP_ADMIN_USERNAME=example-admin --env "KC_BOOTSTRAP_ADMIN_PASSWORD=$admin_password" \
    --env KC_HOSTNAME=http://127.0.0.1:8080 --env KC_HTTP_ENABLED=true --env KC_HEALTH_ENABLED=true \
    --env KC_CACHE=local --env 'WASALX_TEST_EMAIL_RECIPIENT_ALLOWLIST=[]' \
    --mount "type=bind,source=$realm_dir/wasalx-realm.json,target=/opt/keycloak/data/import/wasalx-realm.json,readonly" \
    --mount "type=bind,source=$realm_dir/wasalx-platform-realm.json,target=/opt/keycloak/data/import/wasalx-platform-realm.json,readonly" \
    "$image" start --spi-email-sender--provider=wasalx-fenced --spi-email-template--provider=wasalx-fenced "$@" >/dev/null
  # The container shell expands the readiness status.
  # shellcheck disable=SC2016
  wait_until_ready "$keycloak" /bin/bash -ec '
    exec 3<>/dev/tcp/127.0.0.1/9000
    printf "GET /health/ready HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n" >&3
    IFS= read -r -t 2 status <&3 && [[ "$status" == *" 200 "* ]]
  ' 2>/dev/null
}

bootstrap_realms() {
  docker run --rm --pull never --network "container:$keycloak" --read-only --user 1000:1000 \
    --cap-drop ALL --security-opt no-new-privileges --tmpfs /tmp --entrypoint node \
    --env "WASALX_KEYCLOAK_BOOTSTRAP_MODE=$1" --env KEYCLOAK_ADMIN=example-admin \
    --env "KEYCLOAK_ADMIN_PASSWORD=$admin_password" --env "WASALX_IDENTITY_PROVISIONER_SECRET=${2:-}" \
    --env "WASALX_QUALIFICATION_OWNER_PASSWORD=Ci1!$(openssl rand -hex 24)" \
    --env "WASALX_ISOLATION_OWNER_PASSWORD=Ci1!$(openssl rand -hex 24)" \
    --env "WASALX_PLATFORM_OPERATOR_PASSWORD=Ci1!$(openssl rand -hex 24)" \
    --mount "type=bind,source=$realm_dir,target=/bootstrap,readonly" "$bootstrap" /bootstrap/bootstrap-user.mjs
}

kcadm() {
  docker exec "$keycloak" /opt/keycloak/bin/kcadm.sh "$@" --config /tmp/kcadm.config
}

authenticate_cli() {
  kcadm config credentials --server http://127.0.0.1:8080 --realm master \
    --user example-admin --password "$admin_password"
}

require_version() {
  local library=$1 actual=$2 floor=$3
  if [[ ! $actual =~ ^[0-9]+(\.[0-9]+)+(\.Final)?$ ]] ||
    [[ $(printf '%s\n' "$floor" "$actual" | sort -V | head -n 1) != "$floor" ]]; then
    echo "$library requires a single release at or above $floor" >&2
    return 1
  fi
  printf '%s %s\n' "$library" "$actual"
}

check_jar() {
  local paths=$1 directory=$2 artifact=$3 floor=$4 path version
  local matches=0
  while IFS= read -r path; do
    if [[ $path == "$directory/$artifact-"[0-9]*.jar ]]; then
      version=${path#"$directory/$artifact-"}
      require_version "$artifact" "${version%.jar}" "$floor"
      matches=$((matches + 1))
    fi
  done <<<"$paths"
  [[ $matches == 1 ]] || {
    echo "Expected one $artifact JAR in $directory" >&2
    return 1
  }
}

check_libraries() {
  local root=/opt/keycloak artifact version paths cli member
  paths=$(docker exec "$keycloak" /bin/bash -ec 'printf "%s\n" /opt/keycloak/lib/lib/main/*.jar /opt/keycloak/bin/client/lib/*.jar')
  check_jar "$paths" "$root/lib/lib/main" io.netty.netty-handler 4.1.137.Final
  for artifact in bcprov bcpkix bcutil; do
    check_jar "$paths" "$root/lib/lib/main" "org.bouncycastle.$artifact-jdk18on" 1.85
  done
  check_jar "$paths" "$root/bin/client/lib" bcprov-jdk18on 1.85
  cli=$(docker exec "$keycloak" /bin/bash -ec 'printf "%s\n" /opt/keycloak/bin/client/keycloak-admin-cli-*.jar')
  [[ $cli =~ ^/opt/keycloak/bin/client/keycloak-admin-cli-[0-9.]+\.jar$ ]]
  docker cp "$keycloak:$cli" "$scratch/admin-cli.jar"
  for artifact in core databind; do
    check_jar "$paths" "$root/lib/lib/main" "com.fasterxml.jackson.core.jackson-$artifact" 2.21.7
    version=$(unzip -p "$scratch/admin-cli.jar" "META-INF/maven/com.fasterxml.jackson.core/jackson-$artifact/pom.properties" |
      awk -F= '$1 == "version" { print $2 }')
    require_version "CLI jackson-$artifact" "$version" 2.21.7
    if [[ $artifact == core ]]; then
      member=JsonFactory
    else
      member=ObjectMapper
    fi
    unzip -p "$scratch/admin-cli.jar" "com/fasterxml/jackson/$artifact/$member.class" >/dev/null
  done
}

phase="JAR matching regression"
check_jar $'/fixture/io.netty.netty-handler-4.1.139.Final.jar\n/fixture/io.netty.netty-handler-proxy-4.1.139.Final.jar' \
  /fixture io.netty.netty-handler 4.1.137.Final >/dev/null

phase="pull pinned fixtures"
docker pull "$previous" >/dev/null
postgres=$(python3 -B scripts/release/installer-mirror-images.py fixture keycloak-postgres --pull)
bootstrap=$(python3 -B scripts/release/installer-mirror-images.py fixture keycloak-bootstrap --pull)
docker network create --internal "$network" >/dev/null
docker run --detach --pull never --name "$database" --network "$network" --network-alias keycloak-postgresql \
  --env POSTGRES_USER=keycloak --env "POSTGRES_PASSWORD=$database_password" --env POSTGRES_DB=keycloak \
  "$postgres" >/dev/null
wait_until_ready "$database" pg_isready -q -h 127.0.0.1 -U keycloak -d keycloak

phase="released image realm bootstrap"
start_keycloak "$previous" keycloak --import-realm
bootstrap_realms reconcile
authenticate_cli
probe_id=$(kcadm create users -r wasalx -s username=ci-upgrade-probe -s enabled=true \
  -s email=upgrade-probe@example.invalid -s firstName=Upgrade -s lastName=Probe \
  -s 'requiredActions=["CONFIGURE_TOTP"]' -i)
[[ $probe_id =~ ^[0-9a-f-]{36}$ ]]
docker stop "$keycloak" >/dev/null
docker rm --volumes "$keycloak" >/dev/null
docker exec "$database" pg_dump -U keycloak -Fc keycloak >"$scratch/before.dump"

phase="candidate upgrade"
start_keycloak "$candidate" keycloak
check_libraries
bootstrap_realms preserve-existing
bootstrap_realms reconcile "$provisioner_secret"
authenticate_cli
kcadm get "users/$probe_id" -r wasalx | jq -e --arg id "$probe_id" '.id == $id and .username == "ci-upgrade-probe"' >/dev/null

phase="conditional membership disable and recovery"
docker run --rm --pull never --network "container:$keycloak" --read-only --user 1000:1000 \
  --cap-drop ALL --security-opt no-new-privileges --entrypoint node \
  --env KEYCLOAK_ADMIN=example-admin --env "KEYCLOAK_ADMIN_PASSWORD=$admin_password" \
  --env "PROBE_ID=$probe_id" --env "PROVISIONER_SECRET=$provisioner_secret" \
  --mount "type=bind,source=$realm_dir,target=/bootstrap,readonly" \
  "$bootstrap" /bootstrap/test-membership.mjs
docker stop "$keycloak" >/dev/null
docker rm --volumes "$keycloak" >/dev/null
echo 'Candidate upgraded the existing PostgreSQL database and preserved both realms and the probe user.'

phase="restore and boot the released image"
docker exec "$database" createdb -U keycloak keycloak_restored
docker exec -i "$database" pg_restore -U keycloak --exit-on-error -d keycloak_restored <"$scratch/before.dump"
start_keycloak "$previous" keycloak_restored
bootstrap_realms preserve-existing
authenticate_cli
kcadm get "users/$probe_id" -r wasalx | jq -e --arg id "$probe_id" '.id == $id and .username == "ci-upgrade-probe"' >/dev/null
echo 'The released image booted from the pre-upgrade backup and preserved both realms and the probe user.'
