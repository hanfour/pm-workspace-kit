#!/usr/bin/env bash
# Build/refresh mra PKB for ACTIVE OneAD repos so the Slack gateway's code
# reviews come out COMPLETE. The review agents lean on PKB instead of
# full-codebase grep; without a PKB they hit --max-turns and mra honestly
# reports REVIEW_INCOMPLETE. prepareReviewClone copies each repo's
# .mra/pkb into the review checkout, so a fresh + valid PKB per active repo is
# all the gateway needs.
#
# Idempotent: asks `mra pkb-status` for each repo and (re)builds when the PKB is
# incomplete, invalid or stale, or missing on an active repo.
#
# Run on-demand:   bash scripts/pkb-refresh.sh [--dry-run]
# Run via cron/launchd for (c) — see scripts/pkb-refresh.plist.
#
# Env: MRA_WORKSPACE (default ~/OneAD), MRA_BIN (default ~/multi-repo-agent/bin/mra.sh),
#      PKB_REFRESH_ACTIVE_DAYS (default 30), PKB_REFRESH_CONCURRENCY (default 1),
#      PKB_REFRESH_GH_USER (optional gh identity for fetch-token lookup).
set -uo pipefail

WORKSPACE="${MRA_WORKSPACE:-$HOME/OneAD}"
MRA="${MRA_BIN:-$HOME/multi-repo-agent/bin/mra.sh}"
MAX_AGE_DAYS="${PKB_REFRESH_ACTIVE_DAYS:-30}"
# 1 by default: each `mra analyze` already runs 4 core agents in parallel, so
# 2 repos = 8 concurrent claude calls, which can trip API rate limits and make
# generators cut off. Raise via env only if your limits are comfortable.
CONCURRENCY="${PKB_REFRESH_CONCURRENCY:-1}"
[[ "$CONCURRENCY" =~ ^[1-9][0-9]*$ ]] || { echo "pkb-refresh: concurrency must be a positive integer" >&2; exit 1; }
DRY_RUN=false
[[ "${1:-}" == "--dry-run" ]] && DRY_RUN=true

[[ -x "$MRA" || -f "$MRA" ]] || { echo "pkb-refresh: mra not found at $MRA" >&2; exit 1; }

# Keep the token in this shell only; pass it to mra (pkb-status and analyze) as
# MRA_GIT_FETCH_TOKEN, never in an argument.
FETCH_TOKEN="${MRA_GIT_FETCH_TOKEN:-}"
if [[ -z "$FETCH_TOKEN" && -n "${PKB_REFRESH_GH_USER:-}" ]]; then
  if token_from_gh=$(gh auth token --user "$PKB_REFRESH_GH_USER" 2>/dev/null) && [[ -n "$token_from_gh" ]]; then
    FETCH_TOKEN="$token_from_gh"
  else
    echo "[warn] could not get a GitHub fetch token; continuing without one" >&2
  fi
fi
unset MRA_GIT_FETCH_TOKEN

# What state a PKB is in is mra's call (`mra pkb-status`), so this script, the
# gateway and mra itself can no longer disagree. Until 2026-12 each had its own
# check, and this one called two broken PKBs "fresh + valid" ten nights running.
# What to DO about a state (rebuild now, or wait for activity) stays here.
if ! bash "$MRA" --help 2>/dev/null | grep -q "pkb-status"; then
  # An older mra treats an unknown command as project names and launches them.
  echo "pkb-refresh: $MRA has no pkb-status command; update multi-repo-agent first" >&2
  exit 1
fi

# Prints "<state><TAB><reason>". state is mra's (missing, incomplete, invalid,
# stale, fresh, unknown) or "error" when mra could not be asked.
pkb_state() {
  local proj="$1" out
  if [[ -n "$FETCH_TOKEN" ]]; then
    out=$(MRA_WORKSPACE="$WORKSPACE" MRA_GIT_FETCH_TOKEN="$FETCH_TOKEN" bash "$MRA" pkb-status "$proj" --json 2>/dev/null)
  else
    out=$(MRA_WORKSPACE="$WORKSPACE" bash "$MRA" pkb-status "$proj" --json 2>/dev/null)
  fi || { printf 'error\tmra pkb-status failed'; return; }
  jq -r '[.state, .reason] | @tsv' <<<"$out" 2>/dev/null || printf 'error\tunreadable mra pkb-status output'
}

# Special repos to never auto-analyze (token/auth or sync-excluded; override via env).
EXCLUDE="${PKB_REFRESH_EXCLUDE:-OneToken reqbot-slack}"

targets=()
status_errors=0
for dir in "$WORKSPACE"/*/; do
  dir="${dir%/}"
  [[ -d "$dir/.git" ]] || continue
  proj=$(basename "$dir")
  # Case-insensitive: the list names repos the way people write them
  # ("OneToken"), the directory is lowercase ("onetoken").
  case " $(printf '%s' "$EXCLUDE" | tr '[:upper:]' '[:lower:]') " in
    *" $(printf '%s' "$proj" | tr '[:upper:]' '[:lower:]') "*) echo "[excl]  $proj — excluded"; continue ;;
  esac
  IFS=$'\t' read -r state reason < <(pkb_state "$proj")
  last=$(git -C "$dir" log -1 --format=%ct 2>/dev/null || echo 0)
  days=$(( ( $(date +%s) - last ) / 86400 ))
  case "$state" in
    incomplete|invalid|stale)
      # An existing PKB means this repo has been analyzed → it is reviewed; a bad
      # one must be rebuilt regardless of how quiet its main branch is (a repo can
      # have a quiet main but active PRs — e.g. finance-system-ui).
      echo "[build] $proj — $state ($reason)"
      targets+=("$proj") ;;
    missing)
      if [[ "$days" -le "$MAX_AGE_DAYS" ]]; then
        echo "[build] $proj — missing (active ${days}d)"
        targets+=("$proj")
      else
        echo "[skip]  $proj — missing, main quiet (${days}d); raise PKB_REFRESH_ACTIVE_DAYS to include"
      fi ;;
    fresh|unknown)
      echo "[skip]  $proj — $state ($reason)" ;;
    *)
      echo "[warn]  $proj — ${reason:-no state from mra}" >&2
      status_errors=$((status_errors + 1)) ;;
  esac
done

echo "[plan] (re)build ${#targets[@]} repo(s) at concurrency $CONCURRENCY: ${targets[*]:-none}"
# A repo whose state could not be read is a failure of this run, not a skip.
$DRY_RUN && { echo "[dry-run] not building"; [[ "$status_errors" -eq 0 ]]; exit; }
[[ ${#targets[@]} -eq 0 ]] && { echo "[refresh] nothing to do"; [[ "$status_errors" -eq 0 ]]; exit; }

# Bounded-concurrency batches (portable; no `wait -n` dependency).
i=0
failed=0
while [[ $i -lt ${#targets[@]} ]]; do
  pids=()
  for (( j=0; j<CONCURRENCY && i<${#targets[@]}; j++, i++ )); do
    proj="${targets[$i]}"
    ( cd "$WORKSPACE/$proj" \
        && if [[ -n "$FETCH_TOKEN" ]]; then \
          MRA_WORKSPACE="$WORKSPACE" MRA_GIT_FETCH_TOKEN="$FETCH_TOKEN" bash "$MRA" analyze "$proj" > "/tmp/pkb-refresh-$proj.log" 2>&1; \
        else \
          MRA_WORKSPACE="$WORKSPACE" bash "$MRA" analyze "$proj" > "/tmp/pkb-refresh-$proj.log" 2>&1; \
        fi \
        && echo "[done] $proj" \
        || { echo "[FAIL] $proj — see /tmp/pkb-refresh-$proj.log" >&2; exit 1; } ) &
    pids+=("$!")
  done
  for p in "${pids[@]}"; do
    if ! wait "$p"; then failed=$((failed + 1)); fi
  done
done
unread=""
[[ "$status_errors" -gt 0 ]] && unread=", $status_errors without a state"
echo "[refresh] complete: $((${#targets[@]} - failed)) succeeded, $failed failed$unread"
[[ "$failed" -eq 0 && "$status_errors" -eq 0 ]]
