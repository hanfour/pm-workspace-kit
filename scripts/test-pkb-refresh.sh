#!/usr/bin/env bash
# What a PKB's state IS belongs to `mra pkb-status` and is tested in
# multi-repo-agent (tests/test_pkb_status.sh). This tests what the nightly
# script DOES with each state, how it hands mra the fetch token, and how it
# reports failures.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKB_REFRESH="$SCRIPT_DIR/pkb-refresh.sh"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pkb-refresh-test.XXXXXX")"
PROJECT="example-ui-$$"
WORKSPACE="$TMP/workspace"
BIN="$TMP/bin"
FAKE_TOKEN="test-fetch-token"
RUN_STDOUT=""
RUN_STDERR=""
RUN_RC=0

cleanup() {
  rm -f "/tmp/pkb-refresh-$PROJECT.log" "/tmp/pkb-refresh-$PROJECT-second.log"
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { printf 'FAIL: %s\n' "$1" >&2; printf '%s\n%s\n' "$RUN_STDOUT" "$RUN_STDERR" >&2; exit 1; }
assert_contains() { [[ "$1" == *"$2"* ]] || fail "expected output to contain: $2"; }
assert_not_contains() { [[ "$1" != *"$2"* ]] || fail "output unexpectedly contained: $2"; }

# State mra reports for a project: state + reason, or a raw body via $3.
set_state() {
  local proj="$1" state="$2"
  printf '{"schema":"io.mra.pkb-status/v1","project":"%s","state":"%s","reason":"reason for %s"}\n' \
    "$proj" "$state" "$state" > "$MRA_STATUS_DIR/$proj.json"
}

run_refresh() {
  RUN_RC=0
  bash "$PKB_REFRESH" "$@" > "$TMP/stdout" 2> "$TMP/stderr" || RUN_RC=$?
  RUN_STDOUT="$(<"$TMP/stdout")"
  RUN_STDERR="$(<"$TMP/stderr")"
}
analyze_calls() { grep -c '^analyze ' "$MRA_CALLS" 2>/dev/null || true; }

mkdir -p "$BIN" "$WORKSPACE" "$TMP/home" "$TMP/status"
export HOME="$TMP/home"
export PATH="$BIN:$PATH"
export MRA_WORKSPACE="$WORKSPACE"
export MRA_BIN="$BIN/mra"
export MRA_CALLS="$TMP/mra-calls"
export MRA_STATUS_DIR="$TMP/status"
export MRA_TOKEN_CAPTURE="$TMP/mra-token-capture"
export GH_CALLS="$TMP/gh-calls"
export GH_FAIL=0
export GH_FAKE_TOKEN="$FAKE_TOKEN"
export PKB_REFRESH_GH_USER="example-user"
export PKB_REFRESH_CONCURRENCY=1
unset MRA_GIT_FETCH_TOKEN PKB_REFRESH_EXCLUDE
: > "$MRA_CALLS"

cat > "$BIN/mra" <<'MRA_STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "$MRA_CALLS"
case "${1:-}" in
  --help)
    [[ "${MRA_OLD:-0}" == 1 ]] && { echo "usage: mra analyze <project>"; exit 0; }
    echo "usage: mra analyze <project> | mra pkb-status <project> [--json]" ;;
  pkb-status)
    printf '%s %s\n' "$2" "${MRA_GIT_FETCH_TOKEN-<unset>}" >> "$MRA_TOKEN_CAPTURE"
    [[ "${MRA_STATUS_FAIL:-}" != "$2" ]] || exit 1
    cat "$MRA_STATUS_DIR/$2.json" ;;
  analyze)
    [[ "${MRA_FAIL_PROJECT:-}" != "$2" ]] || exit 1
    exit "${MRA_FAIL:-0}" ;;
esac
MRA_STUB
chmod +x "$BIN/mra"

cat > "$BIN/gh" <<'GH_STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$GH_CALLS"
[[ "${GH_FAIL:-0}" == 1 ]] && { printf '%s\n' "$GH_FAKE_TOKEN" >&2; exit 1; }
printf '%s\n' "$GH_FAKE_TOKEN"
GH_STUB
chmod +x "$BIN/gh"

new_repo() {
  local dir="$WORKSPACE/$1"
  git init -q "$dir"
  git -C "$dir" -c user.name=t -c user.email=t@e commit -q --allow-empty -m base
  [[ -z "${2:-}" ]] || GIT_COMMITTER_DATE="$2" git -C "$dir" -c user.name=t -c user.email=t@e commit -q --allow-empty --amend -m base
}
new_repo "$PROJECT"

# --- each state mra reports leads to the right decision ---
for state in incomplete invalid stale; do
  set_state "$PROJECT" "$state"
  run_refresh --dry-run
  assert_contains "$RUN_STDOUT" "[build] $PROJECT — $state (reason for $state)"
done
for state in fresh unknown; do
  set_state "$PROJECT" "$state"
  run_refresh --dry-run
  assert_contains "$RUN_STDOUT" "[skip]  $PROJECT — $state (reason for $state)"
done
set_state "$PROJECT" missing
run_refresh --dry-run
assert_contains "$RUN_STDOUT" "[build] $PROJECT — missing (active 0d)"
[[ "$(analyze_calls)" == 0 ]] || fail "dry-run invoked mra analyze"

# A missing PKB on a quiet repo waits for activity.
new_repo "$PROJECT-quiet" "2000-01-01T00:00:00Z"
set_state "$PROJECT-quiet" missing
run_refresh --dry-run
assert_contains "$RUN_STDOUT" "[skip]  $PROJECT-quiet — missing, main quiet"
rm -rf "$WORKSPACE/$PROJECT-quiet"

# --- the fetch token reaches mra through the environment, never the output ---
set_state "$PROJECT" stale
: > "$MRA_TOKEN_CAPTURE"
run_refresh
[[ "$RUN_RC" == 0 ]] || fail "refresh failed"
grep -qx "auth token --user example-user" "$GH_CALLS" || fail "gh was not asked for the token"
grep -qx "$PROJECT $FAKE_TOKEN" "$MRA_TOKEN_CAPTURE" || fail "pkb-status did not get the token"
assert_not_contains "$RUN_STDOUT$RUN_STDERR$(<"$MRA_CALLS")" "$FAKE_TOKEN"
assert_contains "$RUN_STDOUT" "[done] $PROJECT"

# A failed gh lookup warns and still runs, without a token.
export GH_FAIL=1
: > "$MRA_TOKEN_CAPTURE"
run_refresh --dry-run
assert_contains "$RUN_STDERR" "could not get a GitHub fetch token"
grep -qx "$PROJECT <unset>" "$MRA_TOKEN_CAPTURE" || fail "pkb-status got a token after gh failed"
assert_not_contains "$RUN_STDOUT$RUN_STDERR" "$FAKE_TOKEN"
export GH_FAIL=0

# --- a repo whose state cannot be read fails the run, loudly ---
export MRA_STATUS_FAIL="$PROJECT"
run_refresh --dry-run
[[ "$RUN_RC" != 0 ]] || fail "an unreadable state was treated as success"
assert_contains "$RUN_STDERR" "[warn]  $PROJECT — mra pkb-status failed"
unset MRA_STATUS_FAIL

# --- an mra without pkb-status is refused before anything runs ---
# Older mra reads an unknown command as project names and launches sessions.
export MRA_OLD=1
: > "$MRA_CALLS"
run_refresh --dry-run
[[ "$RUN_RC" != 0 ]] || fail "an mra without pkb-status was accepted"
assert_contains "$RUN_STDERR" "has no pkb-status command"
[[ "$(grep -c -v '^--help' "$MRA_CALLS")" == 0 ]] || fail "an old mra was called with pkb-status"
unset MRA_OLD

# --- exclusions are case-insensitive ---
upper=$(printf '%s' "$PROJECT" | tr '[:lower:]' '[:upper:]')
PKB_REFRESH_EXCLUDE="$upper" run_refresh --dry-run
assert_contains "$RUN_STDOUT" "[excl]  $PROJECT"

# --- build failures are counted and fail the run ---
new_repo "$PROJECT-second"
set_state "$PROJECT-second" stale
export MRA_FAIL_PROJECT="$PROJECT"
run_refresh
[[ "$RUN_RC" != 0 ]] || fail "partially failed analyze returned success"
assert_contains "$RUN_STDOUT" "1 succeeded, 1 failed"
assert_contains "$RUN_STDOUT" "[done] $PROJECT-second"
unset MRA_FAIL_PROJECT
export MRA_FAIL=1
run_refresh
[[ "$RUN_RC" != 0 ]] || fail "failed analyze returned success"
assert_contains "$RUN_STDOUT" "0 succeeded, 2 failed"
assert_contains "$RUN_STDERR" "[FAIL] $PROJECT"
export MRA_FAIL=0

printf 'PASS: pkb-refresh decisions per mra state, token handling, unreadable state, old mra, exclusions and failures\n'
