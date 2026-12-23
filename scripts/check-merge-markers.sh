#!/usr/bin/env bash
# Merge-marker gate.
#
# Fail-closed contract:
#   0 = the scan RAN over a non-empty file set and found no conflict markers
#   1 = markers were found, OR the scan could not run (missing rg, missing scan
#       path, zero files scanned). A scan that read nothing never reports PASS.
#
# History: this script used to be `if rg -n "<markers>" apps docs; then ...`,
# which conflated "no matches" (rg exit 1) with "error" (rg exit >= 2, e.g. a
# renamed or deleted scan path), so `if` treated every failure as "clean" and the
# gate exited 0 having scanned nothing. It also only covered apps/ and docs/,
# leaving packages/, scripts/, .github/ and root files unscanned.
set -uo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
PATTERN='^(<<<<<<<|=======|>>>>>>>)'
# Source directories that must exist for this repository to be scannable at all.
REQUIRED_PATHS="apps docs packages scripts"
# Scanned when present, never required (a checkout may legitimately lack them).
OPTIONAL_PATHS=".github"

fail_gate() {
  echo "Merge-marker gate: NO-GO - $1" >&2
  exit 1
}

if [ ! -d "$REPO_ROOT" ]; then
  fail_gate "repository root not found: $REPO_ROOT"
fi

if ! command -v rg >/dev/null 2>&1; then
  fail_gate "ripgrep (rg) is not available on PATH, so merge markers cannot be detected"
fi

TARGETS=""
for path_name in $REQUIRED_PATHS; do
  if [ ! -d "$REPO_ROOT/$path_name" ]; then
    fail_gate "required scan path is missing: $REPO_ROOT/$path_name (a renamed or removed source directory must not silently disable this check)"
  fi
  TARGETS="$TARGETS $path_name"
done
for path_name in $OPTIONAL_PATHS; do
  if [ -d "$REPO_ROOT/$path_name" ]; then
    TARGETS="$TARGETS $path_name"
  else
    echo "Merge-marker gate: note - optional scan path not present, skipped: $REPO_ROOT/$path_name" >&2
  fi
done

WORK="$(mktemp -d)"
if [ -z "$WORK" ] || [ ! -d "$WORK" ]; then
  fail_gate "could not create a temp directory for scan output, so the scan cannot be trusted"
fi
trap 'rm -rf "$WORK"' EXIT

# 1) Prove the scan has something to read. Counting files first turns "the scan
#    path exists but yields no files" into a visible failure instead of a pass.
# shellcheck disable=SC2086
( cd "$REPO_ROOT" && rg --files $TARGETS ) >"$WORK/files.txt" 2>"$WORK/enum.err"
enum_status=$?
if [ "$enum_status" -ge 2 ]; then
  cat "$WORK/enum.err" >&2
  fail_gate "could not enumerate files to scan (rg exit $enum_status)"
fi
FILE_COUNT="$(wc -l <"$WORK/files.txt" | tr -d '[:space:]')"
if [ "${FILE_COUNT:-0}" -eq 0 ]; then
  fail_gate "no files were found to scan under $REPO_ROOT (targets:$TARGETS); refusing to report a pass for an empty scan"
fi

# 2) Search the required directories.
# shellcheck disable=SC2086
( cd "$REPO_ROOT" && rg -n --with-filename "$PATTERN" $TARGETS ) >"$WORK/dir.out" 2>"$WORK/dir.err"
dir_status=$?
if [ "$dir_status" -ge 2 ]; then
  cat "$WORK/dir.err" >&2
  fail_gate "merge-marker scan failed (rg exit $dir_status)"
fi

# 3) Search root-level files (depth 1, so the directory scan above is not
#    repeated). Hidden entries are excluded, which also keeps .git out.
( cd "$REPO_ROOT" && rg -n --with-filename --max-depth 1 "$PATTERN" . ) >"$WORK/root.out" 2>"$WORK/root.err"
root_status=$?
if [ "$root_status" -ge 2 ]; then
  cat "$WORK/root.err" >&2
  fail_gate "merge-marker scan of root files failed (rg exit $root_status)"
fi

cat "$WORK/dir.out" "$WORK/root.out" >"$WORK/markers.txt"
MARKER_HITS="$(wc -l <"$WORK/markers.txt" | tr -d '[:space:]')"

if [ "$dir_status" -eq 0 ] || [ "$root_status" -eq 0 ]; then
  if [ "${MARKER_HITS:-0}" -eq 0 ]; then
    # rg reported matches but printed nothing: the scan result is not trustworthy.
    fail_gate "rg reported conflict markers but produced no matching lines (rg exits 0/1/2 for match/no-match/error)"
  fi
  echo "Merge markers detected"
  cat "$WORK/markers.txt"
  fail_gate "merge markers found in $MARKER_HITS line(s) across $FILE_COUNT scanned file(s)"
fi

echo "Merge-marker gate: GO - no conflict markers in $FILE_COUNT scanned file(s) under $REPO_ROOT"
exit 0
