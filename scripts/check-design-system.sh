#!/bin/bash
# Design system lint — run in CI to catch violations (#435).
# See DESIGN-SYSTEM.md for the full spec.
#
#   bash scripts/check-design-system.sh [dir]     # dir defaults to .
#
# Scans what git tracks (so node_modules, dist and other build output are never
# read); outside a git checkout it walks the tree and skips those directories.
# CSS-only scanning missed the place drift accumulates, inline styles in
# .tsx/.jsx, so the banned-variable rule covers all three.
set -uo pipefail

ROOT="${1:-.}"
FAIL=0

# Print the files under ROOT matching the given extensions, NUL-separated.
list_files() {
  if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    local pathspecs=()
    for ext in "$@"; do pathspecs+=("*.$ext"); done
    git -C "$ROOT" ls-files -z -- "${pathspecs[@]}"
  else
    local names=()
    for ext in "$@"; do names+=(-o -name "*.$ext"); done
    (cd "$ROOT" && find . -type f \( "${names[@]:1}" \) \
      -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path './.git/*' -print0)
  fi
}

# grep -n -E PATTERN over the listed files. Output captured so a hit in any
# xargs batch is never lost to the pipeline's exit status.
scan() {
  local pattern="$1"
  shift
  list_files "$@" | (cd "$ROOT" && xargs -0 -r grep -H -n -E "$pattern" 2>/dev/null) || true
}

# Vendored, generated or intentionally self-contained files are never judged.
EXCLUDE='\.min\.|prism|test/fixtures|/dist/|node_modules/|\.test\.|\.spec\.'

# 1. Banned CSS variable names (old aliases), in CSS and in inline styles.
# --bg and the others match followed by : or ) but not as a compound (--icon-bg).
# --error is retired in favour of --danger.
BANNED_VARS='var\(--(bg|surface|border|glass|dock|error)[,)]|--(bg|surface|border|glass|dock|error)\s*:'
hits=$(scan "$BANNED_VARS" css tsx jsx | grep -v -E "$EXCLUDE" || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "FAIL: Found banned CSS variable names. Use standard tokens from DESIGN-SYSTEM.md"
  echo "  --bg → --paper, --surface → --panel, --border → --line, --glass → --panel, --error → --danger"
  FAIL=1
fi

# 2. Dark mode must use [data-theme], not .dark class
hits=$(scan 'html\.dark\b' css | grep -v -E "$EXCLUDE" || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "FAIL: Found html.dark selector. Use :root[data-theme='dark'] instead"
  FAIL=1
fi

# 3. Theme storage key must be 'stores-theme'. The compliance package describes
# these keys in comments and tests, so it is not judged here.
hits=$(scan 'localStorage.*theme' js ts tsx | grep -v 'stores-theme' | grep -v -E "$EXCLUDE|packages/compliance/" || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "FAIL: Theme localStorage key must be 'stores-theme'"
  FAIL=1
fi

# 4. classList.add('dark') or classList.remove('dark') — old dark mode toggle
hits=$(scan "classList.*['\"]dark['\"]" js ts tsx | grep -v -E "$EXCLUDE|packages/compliance/" || true)
if [ -n "$hits" ]; then
  echo "$hits"
  echo "FAIL: Found classList dark toggle. Use dataset.theme='dark' instead"
  FAIL=1
fi

if [ "$FAIL" -eq 0 ]; then
  echo "OK: Design system checks passed"
fi

exit $FAIL
