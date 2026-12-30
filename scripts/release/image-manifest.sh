#!/usr/bin/env bash

# Emit the immutable inputs used by an installer, alias, or CodeQL operation.
# Keep this in the existing release helper so incident evidence uses one format.
record_input_identity() {
  local operation=${1:?operation is required} artifact=${2:-} manifest=${3:-} receipt=${4:-}
  local step=${5:-$operation}
  local workflow_sha=${GITHUB_WORKFLOW_SHA:-} commit=${GITHUB_SHA:-}
  local subject_sha=${INPUT_IDENTITY_SUBJECT_SHA-$commit}
  local run=${GITHUB_RUN_ID:-} attempt=${GITHUB_RUN_ATTEMPT:-} job=${GITHUB_JOB:-}
  [[ "$workflow_sha" =~ ^[0-9a-f]{40}$ ]] || { echo '::error::Missing workflow definition SHA for input identity' >&2; return 1; }
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || { echo '::error::Missing executing checkout SHA for input identity' >&2; return 1; }
  [[ "$subject_sha" =~ ^[0-9a-f]{40}$ ]] || { echo '::error::Missing subject SHA for input identity' >&2; return 1; }
  [[ "$run" =~ ^[1-9][0-9]*$ && "$attempt" =~ ^[1-9][0-9]*$ ]] || { echo '::error::Missing workflow run identity' >&2; return 1; }
  [[ -n "${GITHUB_REF:-}" ]] || { echo '::error::Missing workflow ref for input identity' >&2; return 1; }
  [[ -n "$job" && -n "$operation" ]] || { echo '::error::Missing job or operation for input identity' >&2; return 1; }
  local manifest_sha= receipt_sha= digest
  if [[ -n "$manifest" ]]; then
    [[ -f "$manifest" && -r "$manifest" ]] || { echo "::error::Manifest is not a readable regular file: $manifest" >&2; return 1; }
    digest=$(sha256sum -- "$manifest") || { echo "::error::Could not hash manifest: $manifest" >&2; return 1; }
    manifest_sha=${digest%%[[:space:]]*}
    [[ "$manifest_sha" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::Invalid manifest SHA-256: $manifest" >&2; return 1; }
  fi
  if [[ -n "$receipt" ]]; then
    [[ -f "$receipt" && -r "$receipt" ]] || { echo "::error::Receipt is not a readable regular file: $receipt" >&2; return 1; }
    digest=$(sha256sum -- "$receipt") || { echo "::error::Could not hash receipt: $receipt" >&2; return 1; }
    receipt_sha=${digest%%[[:space:]]*}
    [[ "$receipt_sha" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::Invalid receipt SHA-256: $receipt" >&2; return 1; }
  fi
  local identity
  identity=$(jq -cn --arg operation "$operation" --arg workflowSha "$workflow_sha" --arg commit "$commit" \
    --arg job "$job" --arg step "$step" --arg artifact "$artifact" \
    --arg manifest "$manifest" --arg manifestSha256 "$manifest_sha" --arg receipt "$receipt" --arg receiptSha256 "$receipt_sha" \
    --argjson run "$run" --argjson attempt "$attempt" \
    --arg subjectSha "$subject_sha" --arg ref "$GITHUB_REF" \
    '{operation:$operation,workflowSha:$workflowSha,commit:$commit,subjectSha:$subjectSha,ref:$ref,job:$job,step:$step,run:$run,attempt:$attempt,artifact:($artifact | if length == 0 then null else . end),manifest:($manifest | if length == 0 then null else . end),manifestSha256:($manifestSha256 | if length == 0 then null else . end),receipt:($receipt | if length == 0 then null else . end),receiptSha256:($receiptSha256 | if length == 0 then null else . end)}') || return
  printf '%s\n' "$identity"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    printf 'Input identity `%s`\n\n```json\n%s\n```\n' "$operation" "$identity" >> "$GITHUB_STEP_SUMMARY"
  fi
}

# WasalX DEV receipt protocol: attempt-outcome/sorted-images-v1

dev_receipt_query() {
  local filter=$1
  shift
  jq "$@" '
    def valid_pages:
      type == "array" and length > 0
      and (length as $count | all(.[]; type == "array" and length <= 100 and (length > 0 or $count == 1)));
    def positive_integer: type == "number" and . > 0 and . == floor;
    def valid_outcome: IN("DEPLOYED", "GATE_FAILED", "DEPLOY_FAILED", "ROLLED_BACK", "RECOVERY_REQUIRED");
    def valid_receipt($commit; $id):
      type == "object" and (keys == ["attempt", "images", "result", "run"])
      and (.run | positive_integer) and (.attempt | positive_integer)
      and $id == ("\($commit)-\(.run)-\(.attempt)")
      and (.result | valid_outcome)
      and (.images | type == "array" and length <= 100)
      and (.result == "GATE_FAILED" or (.images | length > 0))
      and all(.images[]; type == "string" and test("\\Aghcr\\.io/wasalx/[a-z0-9]+(?:-[a-z0-9]+)*@sha256:[0-9a-f]{64}\\z"))
      and (.images | group_by(split("@")[0]) | all(.[]; (unique | length) == 1));
  '"$filter"
}

validate_dev_receipt() {
  local commit=$1 id=$2 receipt=$3
  dev_receipt_query '
    if length == 1 then .[0] else error("expected one dev receipt") end
    | if valid_receipt($commit; $id) then .images |= sort else error("invalid dev receipt") end
  ' -ces --arg commit "$commit" --arg id "$id" <<< "$receipt"
}

post_dev_deployment_status() {
  local endpoint=$1 deployment=$2 state=$3 description=$4
  local log_url="$GITHUB_SERVER_URL/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"
  jq -cn --arg state "$state" --arg description "$description" --arg url "$log_url" '
    {state: $state, description: $description, log_url: $url, auto_inactive: false}
  ' | gh api --method POST "$endpoint/$deployment/statuses" --input - >/dev/null
}

dev_deployment_history() {
  local endpoint=$1 commit=$2 requested=$3
  # Select receipts and status batches from the same pages. A separate SHA
  # lookup can miss a new deployment whose first status write was interrupted.
  gh api --method GET --paginate --slurp "$endpoint" \
    -f environment=dev -f task=deploy:unattended -f per_page=100 | dev_receipt_query '
      def requested_publication:
        if (.payload | type) == "string" then .payload |= fromjson else . end
        | (.payload.receipt_id == $requested.receipt_id) as $by_id
        | (.sha == $commit and .payload.run == $requested.run and .payload.attempt == $requested.attempt) as $by_attempt
        | if (.payload.receipt_id | type != "string" or length == 0)
            then error("missing stored dev deployment receipt identity")
          elif $by_id != $by_attempt then error("invalid stored dev deployment receipt identity")
          elif $by_id then . else empty end;
      if length == 1 and (.[0] | valid_pages) then .[0] else error("invalid DEV deployment pages") end
      | . as $pages | add
      | if all(.[]; (.id | positive_integer) and (.node_id | type == "string" and length > 0)
            and .environment == "dev" and .task == "deploy:unattended")
          and length == (unique_by(.id) | length)
          and length == (unique_by(.node_id) | length)
        then . else error("ambiguous DEV deployment history") end
      | {
          pages: ($pages | map(map({id, node_id}))),
          receipts: [.[] | requested_publication | {id, payload}]
        }
    ' -ecs --arg commit "$commit" --argjson requested "$requested"
}

dev_status_recorded() {
  local endpoint=$1 result=$2
  # Only a single empty page proves there is no status to replay. Check all
  # pages even when the first row already shows a verified success.
  gh api --paginate --slurp "$endpoint" | dev_receipt_query '
    def valid_status:
      type == "object" and ((has("id") | not) or (.id | positive_integer))
      and (.description == null or (.description | type == "string"))
      and (if $result == "DEPLOYED" then (.state | IN("success", "inactive"))
           else .state == "failure" and .description == $result end);
    if length == 1 and (.[0] | valid_pages) then .[0] | add
    else error("invalid DEV deployment status history") end
    | if all(.[]; valid_status) and ([.[].id | select(. != null)] | length == (unique | length))
      then (length > 0 | tostring) else error("invalid DEV deployment status history") end
  ' -ser --arg result "$result"
}

active_dev_deployments() {
  local page response
  # Bind each GraphQL node to its REST deployment ID before returning successes.
  while IFS= read -r page; do
    [[ "$page" != '[]' ]] || continue
    response=$(jq -c '{
      query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on Deployment { id latestStatus { state } } } }",
      variables: {ids: map(.node_id)}
    }' <<< "$page" | gh api graphql --input -) || return
    jq -sr --argjson page "$page" '
      def valid_status:
        has("latestStatus") and (.latestStatus == null or (.latestStatus.state |
          IN("ERROR", "FAILURE", "INACTIVE", "IN_PROGRESS", "QUEUED", "PENDING", "SUCCESS", "WAITING")));
      if length != 1 then error("invalid DEV status response") else .[0] end
      | if has("errors") or (.data.nodes | type != "array")
          or (.data.nodes | map(.id)) != ($page | map(.node_id))
          or any(.data.nodes[]; valid_status | not)
        then error("incomplete or ambiguous DEV deployment statuses") else .data.nodes end
      | to_entries[] | select(.value.latestStatus.state == "SUCCESS") | $page[.key].id
    ' <<< "$response" || return
  done
}

reconcile_dev_deployments() {
  local endpoint=$1 target=$2 active=$3 id target_active=false
  while IFS= read -r id; do
    if [[ "$id" == "$target" ]]; then
      target_active=true
    elif [[ -n "$id" ]]; then
      post_dev_deployment_status "$endpoint" "$id" inactive "Superseded by verified DEV cutover" || return
    fi
  done <<< "$active"
  if [[ "$target_active" == false ]]; then
    post_dev_deployment_status "$endpoint" "$target" success DEPLOYED || return
  fi
}

record_dev_receipt() {
  local commit=${1,,} id=$2 receipt=$3 current=${4:-false} result run attempt run_info
  local endpoint history deployment payload state recorded active
  receipt=$(validate_dev_receipt "$commit" "$id" "$receipt") || return
  require_main_ancestor "$commit" || return
  read -r run attempt result < <(jq -r '[.run, .attempt, .result] | @tsv' <<< "$receipt") || return
  if [[ "$current" == true && ( "$result" != DEPLOYED || "${GITHUB_RUN_ATTEMPT:-}" != 1 ) ]]; then
    echo '::error::DEV reconciliation requires a fresh dispatch with a verified DEPLOYED receipt' >&2
    return 1
  fi
  run_info=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/attempts/$attempt") || return
  jq -e --arg commit "$commit" --arg repo "$GITHUB_REPOSITORY" --argjson run "$run" --argjson attempt "$attempt" '
    .head_sha == $commit and .head_repository.full_name == $repo and .head_branch == "main"
    and .path == ".github/workflows/ci.yml" and .event == "push" and .id == $run and .run_attempt == $attempt
    and .status == "completed" and .conclusion == "success"
  ' <<< "$run_info" >/dev/null || return

  endpoint="repos/$GITHUB_REPOSITORY/deployments"
  payload=$(jq -c --arg id "$id" '. + {receipt_id: $id}' <<< "$receipt") || return
  history=$(dev_deployment_history "$endpoint" "$commit" "$payload") || return
  # Keep each terminal result in its own deployment so a successful install preserves the rollback history.
  deployment=$(dev_receipt_query '
      .receipts
      | map(
          if (.payload.result | valid_outcome | not) then error("invalid stored dev deployment receipt outcome")
          elif (.payload | del(.receipt_id) | valid_receipt($commit; $payload.receipt_id))
            then .payload.images |= sort
          else error("invalid stored dev deployment receipt") end
        )
      | if group_by(.payload.result) | any(.[]; length > 1)
        then error("duplicate stored dev deployment receipt outcome") else . end
      # One publication has one manifest. A pre-verification gate failure
      # contributes no image evidence, but cannot mask stored disagreements.
      | if ([.[].payload.images, $payload.images] | map(select(length > 0)) | unique | length) > 1
        then error("conflicting dev deployment receipt images for publication attempt") else . end
      | map(select(.payload.result == $payload.result))
      | if length == 0 then ""
        elif length == 1 and .[0].payload == $payload then .[0].id
        else error("conflicting dev deployment receipt") end
    ' -er --arg commit "$commit" --argjson payload "$payload" <<< "$history") || return
  if [[ "$current" == true ]]; then
    # The agent tick lock and DEV workflow queue cover the scan and all writes.
    active=$(jq -ec '.pages[]' <<< "$history" | active_dev_deployments) || return
  fi
  if [[ -z "$deployment" ]]; then
    deployment=$(jq -cn --arg ref "$commit" --argjson payload "$payload" '
      {ref: $ref, environment: "dev", task: "deploy:unattended", auto_merge: false,
       required_contexts: [], production_environment: false, payload: $payload}
    ' | gh api --method POST "$endpoint" --input - | jq -er --arg sha "$commit" 'select(.sha == $sha) | .id // error("missing deployment ID")') || return
  fi
  [[ "$deployment" =~ ^[1-9][0-9]*$ ]] || return 1

  if [[ "$current" == true ]]; then
    reconcile_dev_deployments "$endpoint" "$deployment" "$active" || return
  else
    state=failure
    if [[ "$result" == DEPLOYED ]]; then state=inactive; fi
    recorded=$(dev_status_recorded "$endpoint/$deployment/statuses" "$result") || return
    if [[ "$recorded" == false ]]; then
      post_dev_deployment_status "$endpoint" "$deployment" "$state" "$result" || return
    fi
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

require_clean_code_scanning() {
  local endpoint="repos/$GITHUB_REPOSITORY/code-scanning/alerts?state=open&per_page=100"
  local response blockers count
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
  jobs=$(tier3_records "$endpoint/runs/$run/attempts/$attempt/jobs?per_page=30" jobs) || return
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
  local pin_path=${1-zammad-addon.json} pin addon_repo pinned_commit endpoint event response records candidates query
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
    query="$endpoint/workflows/ci.yml/runs?branch=main&head_sha=$pinned_commit&event=$event&status=success&per_page=100"
    response=$(read_paginated_github_api "$query") || {
      echo "::error::Could not read add-on Tier 3 workflow evidence for $addon_repo ($event)" >&2
      return 1
    }
    records=$(jq -ce --arg repo "$addon_repo" --arg event "$event" '
      def positive_integer: type == "number" and . > 0 and . == floor;
      select(type == "array" and length > 0 and all(.[]; type == "object"))
      | if all(.[]; (.workflow_runs | type == "array" and length <= 100))
        then ([.[].workflow_runs] | add)
        else error("Invalid add-on workflow run pages") end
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
    add | sort_by(.id) | reverse
    | map([.id, .run_attempt, .head_sha] | @tsv) | join("\n")
  ') || return

  # GitHub can lag indexing a run by head SHA. Expand the same successful,
  # paginated Tier 3 history only when the exact-SHA query returned no runs.
  if [[ -z "$candidates" ]]; then
    event_records=()
    for event in schedule workflow_dispatch; do
      query="$endpoint/workflows/ci.yml/runs?branch=main&event=$event&status=success&per_page=100"
      response=$(read_paginated_github_api "$query") || {
        echo "::error::Could not read add-on Tier 3 workflow lookback for $addon_repo ($event)" >&2
        return 1
      }
      records=$(jq -ce --arg repo "$addon_repo" --arg event "$event" '
        def positive_integer: type == "number" and . > 0 and . == floor;
        select(type == "array" and length > 0 and all(.[]; type == "object"))
        | if all(.[]; (.workflow_runs | type == "array" and length <= 100))
          then ([.[].workflow_runs] | add)
          else error("Invalid add-on workflow run pages") end
        | map(select(.head_branch == "main" and .head_repository.full_name == $repo
          and .path == ".github/workflows/ci.yml" and .event == $event
          and .status == "completed" and .conclusion == "success"))
        | if all(.[]; (.id | positive_integer) and (.run_attempt | positive_integer)
            and (.head_sha | type == "string" and test("\\A[0-9a-f]{40}\\z")))
          then . else error("Invalid add-on CI run, attempt or commit") end
      ' <<<"$response" 2>/dev/null) || {
        echo "::error::Invalid add-on Tier 3 workflow lookback for $addon_repo ($event)" >&2
        return 1
      }
      event_records+=("$records")
    done
    candidates=$(printf '%s\n' "${event_records[@]}" | jq -ers '
      add | sort_by(.id) | reverse
      | map([.id, .run_attempt, .head_sha] | @tsv) | join("\n")
    ') || return
  fi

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

download_previous_main_image_manifest() {
  local current=$1 directory=$2 candidates run commit selected=false
  [[ "$current" =~ ^[0-9a-f]{40}$ ]] || {
    echo '::error::Expected the current full main commit SHA' >&2
    return 1
  }
  [[ -d "$directory" ]] || mkdir -p -- "$directory"
  candidates=$(gh run list --repo "$GITHUB_REPOSITORY" --workflow ci.yml --branch main \
    --event push --status success --limit 30 --json databaseId,headSha \
    --jq '.[] | [.databaseId, .headSha] | @tsv') || return
  while IFS=$'\t' read -r run commit; do
    [[ "$run" =~ ^[1-9][0-9]*$ && "$commit" =~ ^[0-9a-f]{40}$ && "$commit" != "$current" ]] || continue
    [[ "$(successful_manifest_jobs "$run")" == 1 ]] || continue
    rm -rf -- "$directory"/*
    if gh run download "$run" --repo "$GITHUB_REPOSITORY" --name images-manifest --dir "$directory"; then
      if jq -e --arg commit "$commit" '
        .schemaVersion == 1 and .repository == "WasalX/wasalx-platform" and
        .platform == "linux/amd64" and .commit == $commit and
        .publicationComplete == true and (.images | type == "object")
      ' "$directory/images-manifest.json" >/dev/null; then
        printf 'Selected verified prior main image manifest from %s (run %s).\n' "$commit" "$run" >&2
        selected=true
        break
      fi
    fi
  done <<< "$candidates"
  [[ "$selected" == true ]]
}

download_nightly_image_manifest() {
  local base=$1 directory=$2 mode=${3:-exact} candidates commit committed_at run jobs artifacts tree catalog complete reason summary
  local now tip_committed_at cutoff examined=0
  local -r max_lag_hours=24 max_commits=50
  local manifest="$directory/images-manifest.json"
  if [[ "$mode" == latest ]]; then
    now=$(date -u +%s) || return
    # Take one shallow snapshot of main and bound the first-parent walk independently.
    git fetch --no-tags --depth="$max_commits" origin refs/heads/main >&2 || return
    candidates=$(git log --first-parent --max-count="$max_commits" --format='%H %ct' FETCH_HEAD) || return
    read -r _ tip_committed_at <<< "$candidates" || return
    # Bound how far qualification can fall behind main, including on days without pushes.
    if (( tip_committed_at > now )); then tip_committed_at=$now; fi
    cutoff=$((tip_committed_at - max_lag_hours * 60 * 60))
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
    artifacts=$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$run/artifacts?name=images-manifest" \
      --jq '[.artifacts[] | select(.expired == false)] | length') || return
    if [[ "$artifacts" == 0 ]]; then
      reason='no available images-manifest artifact'
      echo "Nightly publication unavailable for $commit ($reason)" >&2
      continue
    fi
    [[ "$artifacts" == 1 ]] || return 1

    gh run download "$run" --repo "$GITHUB_REPOSITORY" --name images-manifest --dir "$directory" >&2 || return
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
    summary="BLOCKED: No complete green publication within $max_lag_hours hours of the main tip (searched up to $max_commits first-parent main commits)."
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
  # These whole lines mean GitHub CLI could not start a verifier, so it never judged the evidence.
  if (( status != 1 )) || grep -Fxq \
    -e 'Error: failed to choose verifier based on provided bundle issuer: public good verifier is not available (initialization may have failed)' \
    -e 'Error: failed to choose verifier based on provided bundle issuer: GitHub verifier is not available (initialization may have failed)' \
    -e 'error creating Sigstore verifier: no valid Sigstore verifiers could be initialized' \
    <<< "$diagnostic" || grep -Eiq \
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

# One signature covers every subject, so a single verification binds the whole digest set.
verify_image_provenance_bundle() {
  local manifest=$1 commit=$2 bundle=$3 ref
  ref=$(jq -er 'first(.images[].pullReference)' "$manifest") || return
  verify_published_subject "oci://$ref" "$commit" --bundle "$bundle" \
    --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners || return
  jq -es --slurpfile manifest "$manifest" '
    length == 1 and (.[0].dsseEnvelope.payload | @base64d | fromjson
      | [.subject[] | .name + "@sha256:" + .digest.sha256] | sort)
      == ([$manifest[0].images[].pullReference] | sort)
  ' "$bundle" >/dev/null || {
    echo '::error::Image provenance does not cover the exact published digests' >&2
    return 65
  }
}

# Require GitHub's native attestation and Cosign's registry bundle for every digest,
# then bind the complete verified list to the manifest.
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
      --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners || return "$?"
    verify_published_subject "oci://$ref" "$commit" \
      --bundle-from-oci --predicate-type https://slsa.dev/provenance/v0.2 || return "$?"
  done <<< "$refs"
  jq '. + {verifiedProvenance: ([.images[].digest] | unique)}' "$manifest"
}
