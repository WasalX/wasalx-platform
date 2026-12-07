#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (c) 2026 WasalX
set -euo pipefail

step=$(ruby -ryaml -e '
  action = YAML.safe_load_file(ARGV.fetch(0))
  puts action.fetch("runs").fetch("steps").find { |step| step["id"] == "pnpm" }.fetch("run")
' .github/actions/ci-pnpm/action.yml)
comparison=$(ruby -ryaml -e '
  workflow = YAML.safe_load_file(ARGV.fetch(0), aliases: true)
  steps = workflow.fetch("jobs").fetch("typescript-comparison").fetch("steps")
  puts steps.find { |step| step["name"] == "Enable pinned pnpm" }.fetch("run")
' .github/workflows/typescript-comparison.yml)
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

cat >"$scratch/corepack" <<'BASH'
#!/usr/bin/env bash
if [[ "$1" == install && -n "$MANAGER_FAILURE" ]]; then
  printf '%s\n' 'raw registry fixture diagnostic' >&2
  printf '%s\n' "$MANAGER_DIAGNOSTIC" >&2
  printf '%s\n' '::warning::untrusted fixture annotation' >&2
  exit "$MANAGER_FAILURE"
fi
BASH
cat >"$scratch/pnpm" <<'BASH'
#!/usr/bin/env bash
[[ "$*" == 'store path --silent' && "$COREPACK_ENABLE_NETWORK" == 0 ]] || exit 1
if [[ "${STORE_HAS_NUL:-}" == 1 ]]; then
  printf '%s\000\n' "$STORE_OUTPUT"
  exit 0
fi
printf '%s' "$STORE_OUTPUT"
BASH
chmod +x "$scratch/corepack" "$scratch/pnpm"

export PATH="$scratch:$PATH" MODULES_HASH=fixture RUNNER_PLATFORM=fixture
export GITHUB_OUTPUT="$scratch/usable-output" MANAGER_FAILURE=""
store='/fixture store/manager (1)/v11'
export STORE_OUTPUT="$store"$'\n'
bash -e -o pipefail -c "$step"
grep -Fxq "store=$store" "$GITHUB_OUTPUT"
printf 'Usable manager published the store output.\n'

failed=0
for problem in signing connection; do
  if [[ "$problem" == signing ]]; then
    export MANAGER_DIAGNOSTIC='Error: Cannot find matching keyid: registry-fixture-detail'
    diagnostic='Corepack could not match the registry signing key'
  else
    export MANAGER_DIAGNOSTIC='Error: connect ETIMEDOUT registry-fixture-detail'
    diagnostic='Registry connection failed'
  fi
  export GITHUB_OUTPUT="$scratch/$problem-output" MANAGER_FAILURE=42
  status=0
  bash -e -o pipefail -c "$step" >"$scratch/unavailable-log" 2>&1 || status=$?
  if [[ "$status" != 42 || -e "$GITHUB_OUTPUT" ]] ||
    ! grep -Fxq '::error::Could not install the pinned manager (exit 42)' "$scratch/unavailable-log" ||
    ! grep -Fxq "pnpm bootstrap stderr: $diagnostic" "$scratch/unavailable-log" ||
    grep -Eq 'raw registry fixture diagnostic|registry-fixture-detail|untrusted fixture annotation' "$scratch/unavailable-log"; then
    printf '::error::Manager %s failure failed the redacted stderr contract (exit %s).\n' "$problem" "$status"
    failed=1
  else
    printf 'The bootstrap reported a %s failure and withheld registry details and cache outputs.\n' "$problem"
  fi
done

export MANAGER_FAILURE=""
for caller in cache comparison; do
  if [[ "$caller" == cache ]]; then
    script=$step
    key=store
  else
    script=$comparison
    key=PNPM_STORE_PATH
  fi
  export GITHUB_OUTPUT="$scratch/$caller-output" GITHUB_ENV="$scratch/$caller-env"
  for input in valid empty multiline trailing-blank relative nul; do
    rm -f -- "$GITHUB_OUTPUT" "$GITHUB_ENV"
    export STORE_HAS_NUL=""
    case "$input" in
    valid)
      export STORE_OUTPUT="$store"$'\n'
      ;;
    empty)
      export STORE_OUTPUT=""
      ;;
    multiline)
      export STORE_OUTPUT="$store"$'\n/another\n'
      ;;
    trailing-blank)
      export STORE_OUTPUT="$store"$'\n\n'
      ;;
    relative)
      export STORE_OUTPUT='relative/store'
      ;;
    nul)
      export STORE_OUTPUT="$store" STORE_HAS_NUL=1
      ;;
    esac
    status=0
    bash -e -o pipefail -c "$script" >"$scratch/store-log" 2>&1 || status=$?
    if [[ "$input" == valid ]]; then
      target=$GITHUB_OUTPUT
      if [[ "$caller" == comparison ]]; then target=$GITHUB_ENV; fi
      if [[ "$status" == 0 ]] && grep -Fxq "$key=$store" "$target"; then
        printf '%s accepted a valid absolute store path.\n' "$caller"
        continue
      fi
    elif [[ "$status" == 1 && ! -e "$GITHUB_OUTPUT" && ! -e "$GITHUB_ENV" ]] &&
      grep -Fxq '::error::pnpm store lookup must return one absolute path.' "$scratch/store-log"; then
      printf '%s rejected %s store output before publishing it.\n' "$caller" "$input"
      continue
    fi
    printf '::error::%s failed the %s store output contract (exit %s).\n' "$caller" "$input" "$status"
    failed=1
  done
done

# Run the image bootstrap steps against a clock-free timeout fixture.
# An unbounded Corepack invocation succeeds in the fixture, exposing the missing deadline.
corepack() {
  printf 'corepack %s\n' "$1" >>"$BOOTSTRAP_TRACE"
}
timeout() {
  [[ "$1" == --kill-after=2s ]] || return 99
  case "$2 $3 $4" in
  '5s corepack enable' | '20s corepack install' | '5s pnpm --version') ;;
  *) return 99 ;;
  esac
  if [[ "$4" == "$STALLED_PHASE" ]]; then return 124; fi
  shift 2
  "$@"
}
pnpm() {
  [[ "$*" == --version && "${COREPACK_ENABLE_NETWORK:-}" == 0 ]] || return 98
  node -p 'require(process.env.PIN_MANIFEST).packageManager.slice(5).split("+", 1)[0]'
}
export -f corepack timeout pnpm
export BOOTSTRAP_TRACE="$scratch/image-trace" PIN_MANIFEST="$PWD/package.json"

for dockerfile in Dockerfile.{connector-worker,control-api,identity-policy-activator,invitation-mailer,portal,tenant-provisioner,tenant-workspace-controller,workspace-configurator,workspace-provider} infra/docker/Dockerfile.zammad; do
  bootstrap=$(ruby -e '
    dockerfile = File.read(ARGV.fetch(0))
    step = dockerfile[/^RUN <<\x27PNPM\x27\n(.*?)^PNPM$/m, 1] ||
           dockerfile.gsub(/\\\n[ \t]*/, " ")[/^RUN (.*\bcorepack (?:enable|prepare|install)\b.*)$/, 1]
    abort "Missing pnpm bootstrap RUN" unless step
    puts step.gsub(%r{/tmp/(?:wasalx|zammad)-package\.json}, ENV.fetch("PIN_MANIFEST"))
  ' "$dockerfile")
  phases=(enable install)
  if [[ "$dockerfile" == Dockerfile.workspace-configurator || "$dockerfile" == infra/docker/Dockerfile.zammad ]]; then
    phases+=(--version)
  fi
  for phase in "${phases[@]}"; do
    : >"$BOOTSTRAP_TRACE"
    status=0
    STALLED_PHASE=$phase bash -e -o pipefail -c "$bootstrap" >"$scratch/image-log" 2>&1 || status=$?
    case "$phase" in
    enable)
      expected=""
      diagnostic='enable Corepack shims'
      ;;
    install)
      expected='corepack enable'
      diagnostic='install the pinned manager'
      ;;
    --version)
      expected=$'corepack enable\ncorepack install'
      diagnostic='verify the installed manager'
      ;;
    esac
    if [[ "$status" == 124 && "$(cat "$BOOTSTRAP_TRACE")" == "$expected" ]] &&
      grep -Fq "pnpm bootstrap: $diagnostic" "$scratch/image-log"; then
      printf '%s stopped during the bounded %s phase.\n' "$dockerfile" "$phase"
    else
      printf '::error::%s failed the %s deadline contract (exit %s).\n' "$dockerfile" "$phase" "$status"
      failed=1
    fi
  done
  if ! grep -Eq '^ENV .*COREPACK_ENABLE_NETWORK=0$' "$dockerfile"; then
    printf '::error::%s allows Corepack downloads after the bootstrap.\n' "$dockerfile"
    failed=1
  fi
done

exit "$failed"
