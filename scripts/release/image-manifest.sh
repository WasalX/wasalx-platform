#!/usr/bin/env bash

validate_dev_receipt() {
  local commit=$1 id=$2 receipt=$3
  jq -ces --arg commit "$commit" --arg id "$id" '
    if length == 1 then .[0] else error("expected one dev receipt") end
    | if type == "object" and (keys == ["attempt", "images", "result", "run"])
        and (.run | type == "number" and . > 0 and . == floor)
        and (.attempt | type == "number" and . > 0 and . == floor)
        and $id == ("\($commit)-\(.run)-\(.attempt)")
        and (.result | IN("DEPLOYED", "GATE_FAILED", "DEPLOY_FAILED", "ROLLED_BACK", "RECOVERY_REQUIRED"))
        and (.images | type == "array" and length <= 100)
        and (.result == "GATE_FAILED" or (.images | length > 0))
        and all(.images[]; type == "string" and test("\\Aghcr\\.io/wasalx/[a-z0-9]+(?:-[a-z0-9]+)*@sha256:[0-9a-f]{64}\\z"))
      then .
      else error("invalid dev receipt") end
  ' <<< "$receipt"
}

record_dev_receipt() {
  local commit=${1,,} id=$2 receipt=$3 result run attempt run_info
  local endpoint deployment payload state log_url statuses recorded
  receipt=$(validate_dev_receipt "$commit" "$id" "$receipt") || return
  require_main_ancestor "$commit" || return
  read -r run attempt result < <(jq -r '[.run, .attempt, .result] | @tsv' <<< "$receipt") || return
  run_info=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/attempts/$attempt") || return
  jq -e --arg commit "$commit" --arg repo "$GITHUB_REPOSITORY" --argjson run "$run" --argjson attempt "$attempt" '
    .head_sha == $commit and .head_repository.full_name == $repo and .head_branch == "main"
    and .path == ".github/workflows/ci.yml" and .event == "push" and .id == $run and .run_attempt == $attempt
    and .status == "completed" and .conclusion == "success"
  ' <<< "$run_info" >/dev/null || return

  endpoint="repos/$GITHUB_REPOSITORY/deployments"
  payload=$(jq -c --arg id "$id" '. + {receipt_id: $id}' <<< "$receipt") || return
  deployment=$(gh api --method GET --paginate --slurp "$endpoint" \
    -f sha="$commit" -f environment=dev -f task=deploy:unattended | jq -er --argjson payload "$payload" '
      add | map(if (.payload | type) == "string" then .payload |= fromjson else . end)
      | map(select(.payload.receipt_id == $payload.receipt_id))
      | if length == 0 then ""
        elif length == 1 and .[0].payload == $payload then .[0].id
        else error("conflicting dev deployment receipt") end
    ') || return
  if [[ -z "$deployment" ]]; then
    deployment=$(jq -cn --arg ref "$commit" --argjson payload "$payload" '
      {ref: $ref, environment: "dev", task: "deploy:unattended", auto_merge: false,
       required_contexts: [], production_environment: false, payload: $payload}
    ' | gh api --method POST "$endpoint" --input - | jq -er --arg sha "$commit" 'select(.sha == $sha) | .id // error("missing deployment ID")') || return
  fi
  [[ "$deployment" =~ ^[1-9][0-9]*$ ]] || return 1

  state=failure
  if [[ "$result" == DEPLOYED ]]; then state=success; fi
  log_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
  statuses=$(gh api --paginate --slurp "$endpoint/$deployment/statuses") || return
  recorded=$(jq -er --arg state "$state" --arg result "$result" '
    any(.[][]; .state == $state and .description == $result) | tostring
  ' <<< "$statuses") || return
  if [[ "$recorded" == false ]]; then
    jq -cn --arg state "$state" --arg result "$result" --arg url "$log_url" '
      {state: $state, description: $result, log_url: $url, auto_inactive: ($state == "success")}
    ' | gh api --method POST "$endpoint/$deployment/statuses" --input - >/dev/null || return
  fi
  jq -r --arg commit "$commit" --arg deployment "$deployment" '
    "### dev deployment \(.result)\n\nCommit `\($commit)` · CI run \(.run) attempt \(.attempt) · Deployment \($deployment)\n",
    (.images[] | "- `\(.)`")
  ' <<< "$receipt"
}

require_tag_commit() {
  local tag_ref=$1 commit=$2 refs
  refs=$(git ls-remote --exit-code origin "$tag_ref" "${tag_ref}^{}") || return
  grep -Fxq -e "$commit"$'\t'"$tag_ref" -e "$commit"$'\t'"${tag_ref}^{}" <<< "$refs" || {
    echo '::error::Tag does not resolve to the workflow commit'
    return 1
  }
}

require_main_ancestor() {
  local commit=$1 status
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo '::error::Expected a full main commit SHA'; return 1; }
  status=$(gh api "repos/$GITHUB_REPOSITORY/compare/$commit...main" --jq .status) || return
  [[ "$status" == ahead || "$status" == identical ]] || { echo '::error::Commit is outside main'; return 1; }
}

read_github_api() (
  local diagnostics response attempt status
  local http_error='^gh: (.* \()?HTTP'
  local network_error='deadline exceeded|timed out|connection (reset|refused|aborted|closed)|no such host|network (error|is unreachable)|temporary failure|: EOF$|unexpected EOF|broken pipe|server misbehaving|GOAWAY|TLS handshake'
  diagnostics=$(mktemp) || return
  trap 'rm -f -- "$diagnostics"' EXIT

  for attempt in 1 2 3; do
    if response=$(timeout --kill-after=1s 20s gh api "$@" 2>"$diagnostics"); then
      printf '%s\n' "$response"
      return
    else
      status=$?
    fi
    if ((attempt == 3)); then break; fi
    if grep -Eq "$http_error 4[0-9]{2}\)?$" "$diagnostics"; then break; fi
    if ((status != 124 && status != 137)) &&
      ! grep -Eiq "$http_error 5[0-9]{2}\)?$|$network_error" "$diagnostics"; then
      break
    fi
    sleep "$attempt" || return
  done
  return 1
)

read_paginated_github_api() {
  read_github_api --paginate --slurp "$1"
}

codeql_analysis_ids() {
  local endpoint=$1 ref=$2 commit=$3 response
  response=$(timeout --kill-after=1s 10s gh api "$endpoint") || return
  jq -ces --arg ref "$ref" --arg commit "$commit" '
    ["actions", "java-kotlin", "javascript-typescript", "python", "ruby"] as $languages
    | if length != 1 or (.[0] | type != "array" or length > 100 or any(.[]; type != "object")) then
        error("Invalid CodeQL analyses")
      else .[0] end
    | map(select(.analysis_key == ".github/workflows/ci.yml:analyze")) as $rows
    | [$languages[] as $language
      | (first($rows[] | select(.category == ("/language:" + $language))) // error("Missing CodeQL category"))
      | if .ref == $ref and .commit_sha == $commit and .error == "" and .tool.name == "CodeQL"
          and (.id | type == "number" and . > 0 and . == floor)
        then .id else error("CodeQL analysis does not match the qualification commit") end]
  ' <<< "$response" 2>/dev/null
}

require_code_scanning_ref() {
  local endpoint=$1 ref=$2 commit=$3 response
  response=$(timeout --kill-after=1s 10s gh api "$endpoint") || return
  jq -e --arg ref "$ref" --arg commit "$commit" \
    '.ref == $ref and .object.sha == $commit' <<< "$response" >/dev/null
}

require_clean_code_scanning() {
  local endpoint="repos/$GITHUB_REPOSITORY/code-scanning/alerts?state=open&per_page=100"
  local ref=${1-} commit=${2-} encoded ref_endpoint analyses_endpoint before after
  local response blockers count
  if (( $# != 0 )); then
    # The alert API filters by ref. Bind that view to the SHA before and after reading it.
    if [[ $# != 2 || "$ref" != refs/heads/* || ! "$commit" =~ ^[a-f0-9]{40}$ ]] ||
      ! git check-ref-format "$ref"; then
      echo '::error::Code scanning requires a branch ref and full commit SHA' >&2
      return 1
    fi
    encoded=$(jq -nr --arg ref "$ref" '$ref | @uri') || return
    ref_endpoint=$(jq -nr --arg ref "${ref#refs/}" '$ref | split("/") | map(@uri) | join("/")') || return
    ref_endpoint="repos/$GITHUB_REPOSITORY/git/ref/$ref_endpoint"
    analyses_endpoint="repos/$GITHUB_REPOSITORY/code-scanning/analyses?ref=$encoded&tool_name=CodeQL&per_page=100"
    endpoint+="&ref=$encoded"
    if ! require_code_scanning_ref "$ref_endpoint" "$ref" "$commit" ||
      ! before=$(codeql_analysis_ids "$analyses_endpoint" "$ref" "$commit"); then
      echo '::error::CodeQL evidence is unavailable, incomplete, or superseded on the qualification ref' >&2
      return 1
    fi
  fi
  response=$(read_paginated_github_api "$endpoint") || {
    echo '::error::Could not read open code-scanning alerts' >&2
    return 1
  }

  blockers=$(jq -ces '
    def valid_alert:
      (.number | type == "number" and . > 0 and . == floor)
      and (.rule.id | type == "string" and length > 0)
      and (.rule.security_severity_level | . == null or type == "string")
      and (.rule.severity | . == null or type == "string");
    if length != 1 or (.[0] | type != "array" or length == 0 or any(.[]; type != "array"))
      then error("Invalid alert pages") else .[0] | add end
    | if all(.[]; valid_alert) then . else error("Invalid alert metadata") end
    | map({number, rule: .rule.id, severity: [
          (.rule.security_severity_level // "" | ascii_downcase | select(IN("high", "critical"))),
          (.rule.severity // "" | ascii_downcase | select(. == "error"))
        ]} | select(.severity | length > 0))
  ' <<<"$response" 2>/dev/null) || {
    echo '::error::Invalid code-scanning alert response' >&2
    return 1
  }
  count=$(jq -er 'length' <<<"$blockers") || return
  printf '%s open blocking code-scanning alerts.\n' "$count"
  if ((count > 0)); then
    jq -c '.[]' <<<"$blockers"
    return 1
  fi
  if [[ -n "$ref" ]]; then
    if ! after=$(codeql_analysis_ids "$analyses_endpoint" "$ref" "$commit") ||
      [[ "$before" != "$after" ]] || ! require_code_scanning_ref "$ref_endpoint" "$ref" "$commit"; then
      echo '::error::CodeQL evidence or qualification ref changed during the alert check' >&2
      return 1
    fi
    printf 'CodeQL alerts checked on %s at %s, analysis IDs %s\n' "$ref" "$commit" "$before"
  fi
}

tier3_records() {
  local endpoint=$1 field=$2 pages
  pages=$(read_paginated_github_api "$endpoint") || {
    echo '::error::Could not read Tier 3 workflow evidence' >&2
    return 1
  }
  jq -ces --arg field "$field" '
    if length != 1 or (.[0] | type != "array" or length == 0 or length > 10
        or any(.[]; (.[$field] | type != "array" or length > 100)))
      then error("Invalid evidence pages") else .[0] end
    | [.[] | .[$field][]] as $rows
    | if all(.[]; .total_count == ($rows | length)) and all($rows[]; type == "object")
      then $rows else error("Incomplete evidence pages") end
  ' <<<"$pages" 2>/dev/null || {
    echo '::error::Invalid or incomplete Tier 3 workflow evidence' >&2
    return 1
  }
}

tier3_gates_passed() {
  local endpoint=$1 run=$2 attempt=$3 commit=$4 jobs
  [[ "$run" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ ]] || return 1
  jobs=$(tier3_records "$endpoint/runs/$run/attempts/$attempt/jobs?per_page=100" jobs) || return
  jq -er --arg commit "$commit" '
    map(select(.name | IN("ci-gate", "code-scanning-gate")))
    | ((map(.name) | sort) == ["ci-gate", "code-scanning-gate"]
      and all(.[]; .head_sha == $commit and .status == "completed" and .conclusion == "success"))
    | tostring
  ' <<<"$jobs"
}

tier3_commit_status() {
  local repo=$1 base=$2 head=$3 comparison
  comparison=$(read_github_api "repos/$repo/compare/$base...$head?per_page=1") || {
    echo "::error::Could not compare $base with $head in $repo" >&2
    return 1
  }
  jq -ers '
    select(length == 1) | .[0] | objects | .status
    | select(IN("identical", "ahead", "behind", "diverged"))
  ' <<<"$comparison" 2>/dev/null || {
    echo "::error::Invalid commit comparison for $base and $head in $repo" >&2
    return 1
  }
}

require_addon_tier3_lkgr() {
  local pin_path=${1-zammad-addon.json} pin addon_repo pinned_commit endpoint event response records candidates
  local run attempt qualified_sha status passed
  local -a event_records=()

  pin=$(jq -ers '
    select(length == 1) | .[0]
    | select((.repository | strings | test("\\A[A-Za-z0-9._-]+/[A-Za-z0-9._-]+\\z"))
      and (.commit | strings | test("\\A[0-9a-f]{40}\\z")))
    | [.repository, .commit] | @tsv
  ' -- "$pin_path" 2>/dev/null) || {
    echo '::error::Invalid Zammad add-on pin. Expected a repository and a full commit SHA.' >&2
    return 1
  }
  IFS=$'\t' read -r addon_repo pinned_commit <<<"$pin" || return
  if [[ ${GITHUB_REPOSITORY:-} == WasalX/wasalx-platform && $addon_repo != WasalX/wasalx-zammad-addon ]]; then
    echo '::error::Invalid Zammad add-on pin. Expected WasalX/wasalx-zammad-addon.' >&2
    return 1
  fi

  endpoint="repos/$addon_repo/actions"
  for event in schedule workflow_dispatch; do
    response=$(read_github_api "$endpoint/workflows/ci.yml/runs?branch=main&event=$event&status=success&per_page=100") || {
      echo "::error::Could not read add-on Tier 3 workflow evidence for $addon_repo ($event)" >&2
      return 1
    }
    records=$(jq -ces --arg repo "$addon_repo" --arg event "$event" '
      def positive_integer: type == "number" and . > 0 and . == floor;
      select(length == 1) | .[0] | objects | .workflow_runs
      | select(type == "array" and length <= 100 and all(.[]; type == "object"))
      | map(select(.head_branch == "main" and .head_repository.full_name == $repo
        and .path == ".github/workflows/ci.yml" and .event == $event
        and .status == "completed" and .conclusion == "success"))
      | if all(.[]; (.id | positive_integer) and (.run_attempt | positive_integer)
          and (.head_sha | type == "string" and test("\\A[0-9a-f]{40}\\z")))
        then . else error("Invalid add-on CI run, attempt or commit") end
    ' <<<"$response" 2>/dev/null) || {
      echo "::error::Invalid add-on Tier 3 workflow evidence for $addon_repo ($event)" >&2
      return 1
    }
    event_records+=("$records")
  done
  candidates=$(printf '%s\n' "${event_records[@]}" | jq -ers '
    add | sort_by(.id) | reverse | .[:10]
    | map([.id, .run_attempt, .head_sha] | @tsv) | join("\n")
  ') || return

  if [[ -n "$candidates" ]]; then
    while IFS=$'\t' read -r run attempt qualified_sha; do
      status=$(tier3_commit_status "$addon_repo" "$pinned_commit" "$qualified_sha") || return
      [[ "$status" == identical || "$status" == ahead ]] || continue
      status=$(tier3_commit_status "$addon_repo" "$qualified_sha" main) || return
      [[ "$status" == identical || "$status" == ahead ]] || continue

      passed=$(tier3_gates_passed "$endpoint" "$run" "$attempt" "$qualified_sha") || return
      if [[ "$passed" == true ]]; then
        printf 'Tier 3 CI and code-scanning passed for %s pin %s at %s in run %s (attempt %s).\n' \
          "$addon_repo" "$pinned_commit" "$qualified_sha" "$run" "$attempt"
        return 0
      fi
    done <<<"$candidates"
  fi
  echo "::error::No successful Tier 3 CI and code-scanning gate covering pinned add-on commit $pinned_commit in $addon_repo" >&2
  return 1
}

require_tier3_lkgr() {
  local commit=$1 event records candidates run attempt passed
  local endpoint="repos/$GITHUB_REPOSITORY/actions"
  require_main_ancestor "$commit" || return
  for event in schedule workflow_dispatch; do
    records=$(tier3_records "$endpoint/workflows/ci.yml/runs?branch=main&head_sha=$commit&event=$event&status=success&per_page=100" workflow_runs) || return
    candidates=$(jq -er --arg commit "$commit" --arg repo "$GITHUB_REPOSITORY" --arg event "$event" '
      def positive_integer: type == "number" and . > 0 and . == floor;
      map(select(.head_sha == $commit and .head_branch == "main" and .head_repository.full_name == $repo
        and .path == ".github/workflows/ci.yml" and .event == $event
        and .status == "completed" and .conclusion == "success"))
      | if all(.[]; (.id | positive_integer) and (.run_attempt | positive_integer))
        then . else error("Invalid CI run or attempt ID") end
      | sort_by(.id) | reverse | .[:10]
      | map([.id, .run_attempt] | @tsv) | join("\n")
    ' <<<"$records") || return
    [[ -n "$candidates" ]] || continue
    while IFS=$'\t' read -r run attempt; do
      passed=$(tier3_gates_passed "$endpoint" "$run" "$attempt" "$commit") || return
      if [[ "$passed" == true ]]; then
        printf 'Tier 3 CI passed for %s in run %s (attempt %s).\n' "$commit" "$run" "$attempt"
        require_clean_code_scanning || return
        require_addon_tier3_lkgr
        return "$?"
      fi
    done <<<"$candidates"
  done
  echo "::error::No successful exact-SHA Tier 3 CI run for $commit" >&2
  return 1
}

green_main_run() {
  local commit=$1
  gh run list --repo "$GITHUB_REPOSITORY" --workflow ci.yml --branch main \
    --event push --commit "$commit" --status success --limit 1 \
    --json databaseId --jq '.[0].databaseId // empty'
}

successful_manifest_jobs() {
  gh run view "$1" --repo "$GITHUB_REPOSITORY" --json jobs \
    --jq '[.jobs[] | select(.name == "publish / Image digest manifest" and .conclusion == "success")] | length'
}

download_main_image_manifest() {
  local commit=$1 directory=$2 run manifest_jobs
  require_main_ancestor "$commit" || return
  run=$(green_main_run "$commit") || return
  [[ "$run" =~ ^[0-9]+$ ]] || { echo '::error::No green main CI push run for the commit'; return 1; }
  manifest_jobs=$(successful_manifest_jobs "$run") || return
  [[ "$manifest_jobs" == 1 ]] || { echo '::error::No successful Image digest manifest job'; return 1; }
  gh run download "$run" --repo "$GITHUB_REPOSITORY" --name images-manifest --dir "$directory"
}

download_nightly_publication_artifact() (
  local directory=$2 endpoint="repos/$GITHUB_REPOSITORY/actions/artifacts/$1/zip"
  local member
  archive=$(mktemp "$directory/images-manifest.XXXXXX") || return
  trap 'rm -f -- "$archive"' EXIT
  gh api "$endpoint" > "$archive" || return
  for member in images-manifest.json images-manifest-attempt.json; do
    unzip -p "$archive" "$member" > "$directory/$member" || return
  done
)

record_nightly_publication() {
  local commit=$1 run=$2 artifact=$3 directory=$4 attempt hash digests binding_hash source jobs receipt
  local manifest="$directory/images-manifest.json"
  local binding="$directory/images-manifest-attempt.json"
  hash=$(sha256sum "$manifest") || return
  hash="sha256:${hash%% *}"
  digests=$(jq -ecS '
    .images | map_values(.digest | select(type == "string" and test("\\Asha256:[0-9a-f]{64}\\z"))) as $digests
    | if ($digests | length) == length and length > 0 then $digests
      else error("Invalid nightly image digest set") end
  ' "$manifest") || return
  digests=$(sha256sum <<< "$digests") || return
  digests="sha256:${digests%% *}"
  attempt=$(jq -ers --arg run "$run" --arg hash "$hash" '
    select(length == 1) | .[0] | select(.runId == $run and .manifestSha256 == $hash)
    | .runAttempt | strings | select(test("\\A[1-9][0-9]*\\z"))
  ' "$binding") || {
    echo '::error::Nightly publication attempt or manifest digest does not match' >&2
    return 1
  }
  binding_hash=$(sha256sum "$binding") || return
  local endpoint="repos/$GITHUB_REPOSITORY/actions/runs/$run/attempts/$attempt"
  source=$(gh api "$endpoint") || return
  jq -e --arg repo "$GITHUB_REPOSITORY" --arg commit "$commit" --argjson run "$run" --argjson attempt "$attempt" '
    .id == $run and .run_attempt == $attempt and .path == ".github/workflows/ci.yml" and
    .head_repository.full_name == $repo and .head_sha == $commit and .head_branch == "main" and
    .event == "push" and .status == "completed" and .conclusion == "success"
  ' <<< "$source" >/dev/null || return
  jobs=$(tier3_records "$endpoint/jobs?per_page=100" jobs) || return
  jq -e --arg commit "$commit" '
    map(select(.name == "publish / Image digest manifest")) | length == 1 and
    all(.[]; .head_sha == $commit and .status == "completed" and .conclusion == "success")
  ' <<< "$jobs" >/dev/null || return
  receipt=$(jq -cn --arg commit "$commit" --arg run "$run" --arg attempt "$attempt" --arg artifact "$artifact" \
    --arg manifestSha256 "$hash" --arg imageDigestsSha256 "$digests" --arg receiptSha256 "sha256:${binding_hash%% *}" \
    '{$commit, $run, $attempt, $artifact, $manifestSha256, $imageDigestsSha256, $receiptSha256}') || return
  printf '%s\n' "$receipt" > "$directory/nightly-publication.json" || return
  printf 'Installer publication: %s\n' "$receipt" >&2
}

download_nightly_image_manifest() {
  local base=$1 directory=$2 mode=${3:-exact} candidates commit committed_at run jobs artifact tree catalog complete reason summary
  local now cutoff examined=0
  local -r max_age_hours=24 max_commits=50
  local manifest="$directory/images-manifest.json"
  if [[ "$mode" == latest ]]; then
    now=$(date -u +%s) || return
    cutoff=$((now - max_age_hours * 60 * 60))
    # Take one shallow snapshot of main and bound the first-parent walk independently.
    git fetch --no-tags --depth="$max_commits" origin refs/heads/main >&2 || return
    candidates=$(git log --first-parent --max-count="$max_commits" --format='%H %ct' FETCH_HEAD) || return
  else
    require_main_ancestor "$base" >&2 || return
    candidates=$base
    if ! git cat-file -e "$base^{commit}"; then
      git fetch --no-tags --depth=1 origin "$base" >&2 || return
    fi
  fi

  while read -r commit committed_at; do
    examined=$((examined + 1))
    if [[ "$mode" == latest ]] && (( committed_at < cutoff || committed_at > now )); then
      continue
    fi
    run=$(green_main_run "$commit") || return
    if [[ -z "$run" ]]; then
      reason='no green main CI push run'
      echo "Nightly publication unavailable for $commit ($reason)" >&2
      continue
    fi
    [[ "$run" =~ ^[0-9]+$ ]] || return 1
    jobs=$(successful_manifest_jobs "$run") || return
    if [[ "$jobs" == 0 ]]; then
      reason='no successful Image digest manifest job'
      echo "Nightly publication unavailable for $commit ($reason)" >&2
      continue
    fi
    [[ "$jobs" == 1 ]] || return 1
    artifact=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts?name=images-manifest" | jq -er '
      if (.artifacts | type) != "array" or .total_count != (.artifacts | length) then error("Invalid manifest artifact list")
      else [.artifacts[] | select(.expired == false)] end
      | if length == 0 then "" elif length == 1 and .[0].name == "images-manifest" and
          (.[0].id | type == "number" and . > 0 and . == floor) then .[0].id
        else error("Expected one immutable manifest artifact") end
    ') || return
    if [[ -z "$artifact" ]]; then
      reason='no available images-manifest artifact'
      echo "Nightly publication unavailable for $commit ($reason)" >&2
      continue
    fi
    download_nightly_publication_artifact "$artifact" "$directory" >&2 || return
    tree=$(git rev-parse "$commit^{tree}") || return
    catalog=$(git show "$commit:scripts/release/product-images.json") || return
    complete=$(jq -ers --arg commit "$commit" --arg tree "$tree" --arg repo "$GITHUB_REPOSITORY" \
      --argjson catalog "$catalog" '
      if length == 1 and (.[0] | .schemaVersion == 1 and .repository == $repo and .platform == "linux/amd64"
          and .commit == $commit and .tree == $tree and (.images | type) == "object"
          and (((.images | keys) + (.pending | keys)) | sort) == ($catalog | map(.image) | sort)
          and (.pending | type) == "object" and .publicationComplete == ((.pending | length) == 0))
      then .[0].publicationComplete | tostring
      else error("Invalid nightly publication manifest identity or completeness") end
    ' "$manifest") || return
    if [[ "$complete" == false ]]; then
      reason='images-manifest is incomplete'
      echo "Nightly publication unavailable for $commit ($reason)" >&2
      rm -- "$manifest" || return
      rm -f -- "$directory/images-manifest-attempt.json" "$directory/dev-compose.json" || return
      continue
    fi

    record_nightly_publication "$commit" "$run" "$artifact" "$directory" || return

    if [[ "$mode" == latest ]]; then
      summary="Selected main publication $commit (run $run), skipped $((examined - 1)) newer commits."
    else
      summary="Exact main publication $commit is complete (run $run)."
    fi
    printf '%s\n' "$summary" >&2
    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY" || return
    fi
    printf '%s\n' "$commit"
    return
  done <<< "$candidates"

  if [[ "$mode" == latest ]]; then
    summary="BLOCKED: No complete green main publication from the last $max_age_hours hours (searched up to $max_commits first-parent main commits)."
  else
    summary="BLOCKED: Exact main publication for $base is unavailable ($reason)."
  fi
  printf '::error::%s\n' "$summary" >&2
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf '%s\n' "$summary" >> "$GITHUB_STEP_SUMMARY" || return
  fi
  return 1
}

verify_published_subject() {
  local subject=$1 commit=$2 diagnostic status=0
  shift 2
  diagnostic=$(timeout 30s gh attestation verify "$subject" --repo "$GITHUB_REPOSITORY" "$@" \
    --signer-workflow "$GITHUB_REPOSITORY/.github/workflows/branch-image.yml" \
    --source-ref refs/heads/main --source-digest "$commit" 2>&1) || status=$?
  if [[ -n "$diagnostic" ]]; then printf '%s\n' "$diagnostic" >&2; fi
  if (( status == 0 )); then return 0; fi
  if (( status != 1 )) || grep -Eiq \
    '(HTTP(/[0-9.]+)?|status code)[ :]+(401|403|408|429|5[0-9]{2})|deadline exceeded|timed out|timeout|connection (reset|refused|aborted|closed)|no such host|network (error|is unreachable)|temporary failure|\bEOF\b|broken pipe|server misbehaving|GOAWAY|TLS handshake|rate.limit|authentication required|bad credentials' \
    <<< "$diagnostic"; then
    return "$status"
  fi
  # EX_DATAERR tells the deploy agent that the evidence failed verification.
  return 65
}

release_manifest_references() {
  local manifest=$1 commit=$2
  jq -ers --arg commit "$commit" '
    if length == 1 and (.[0] | .commit == $commit and .publicationComplete == true
        and (.images | type == "object" and length > 0))
    then .[0].images else error("invalid release manifest") end
    | [to_entries[] | if (.key | test("\\A[a-z0-9]+(-[a-z0-9]+)*\\z"))
        and (.value.digest | type == "string" and test("\\Asha256:[a-f0-9]{64}\\z"))
        and .value.pullReference == ("ghcr.io/wasalx/" + .key + "@" + .value.digest)
      then .value.pullReference else error("invalid image reference") end]
    | sort[]
  ' "$manifest"
}

generate_release_notes() {
  local manifest=$1 tag=$2 commit=$3 repository=$4 refs ref tags candidate previous='' kind=Release
  local version=${tag%-rc.*} url="${GITHUB_SERVER_URL:?}/$repository"
  local stable_pattern='^v[0-9]+\.[0-9]+\.[0-9]+$'
  [[ "$tag" =~ ^v[A-Za-z0-9_.-]{0,127}$ && "$commit" =~ ^[0-9a-f]{40}$ && "$repository" == WasalX/wasalx-platform ]] || {
    printf '::error::Invalid release notes source identity\n' >&2
    return 1
  }
  refs=$(release_manifest_references "$manifest" "$commit") || return
  tags=$(git for-each-ref --merged="$commit" --sort=-version:refname --format='%(refname:lstrip=2)' 'refs/tags/v*') || return
  while IFS= read -r candidate; do
    if [[ "$candidate" =~ $stable_pattern && "$candidate" != "$version" ]]; then
      previous=$candidate
      break
    fi
  done <<<"$tags"
  if [[ "$tag" == v*-rc.* ]]; then kind='Release candidate'; fi
  printf "## Highlights\n\n%s \`%s\` from source commit \`%s\`.\n\nVerified image digests\n\n" "$kind" "$tag" "$commit"
  while IFS= read -r ref; do
    printf -- "- \`%s\`\n" "$ref"
  done <<<"$refs"
  printf '\n## Milestone & Full Diff\n\n'
  printf -- '- [Milestone %s](%s/issues?q=milestone%%3A%s)\n' "$version" "$url" "$version"
  if [[ -n "$previous" ]]; then
    printf -- '- [Full Diff](%s/compare/%s...%s)\n' "$url" "$previous" "$tag"
  else
    printf -- '- [Source history](%s/commits/%s)\n' "$url" "$commit"
  fi
}

# Verify the canonical publication, then bind a complete list to the RC manifest.
attest_release_manifest() {
  local manifest=$1 commit=$2 refs ref status
  refs=$(release_manifest_references "$manifest" "$commit") || {
    status=$?
    case $status in
      1|4|5) return 65 ;;
      *) return "$status" ;;
    esac
  }
  while IFS= read -r ref; do
    verify_published_subject "oci://$ref" "$commit" \
      --bundle-from-oci --predicate-type https://slsa.dev/provenance/v0.2 || return "$?"
  done <<< "$refs"
  jq '. + {verifiedProvenance: ([.images[].digest] | unique)}' "$manifest"
}
