#!/usr/bin/env bash
# FF is not called a beta where people read of it: each line that does is printed with its file, and the check fails.
# What isn't ready is said by name instead, on the documentation's page of limits (www/docs/src/limits.md).
#   hack/check-wording.sh [<repository>]     this one without a folder; the files git tracks there
# Refused in any use: the website, the blog and the documentation's pages, and the console's, the admin app's and the
# backend's sources. An example's alias may be named beta, so ff's sources and templates, the README and the guides are
# refused only what names FF, its server or its plan so. History keeps its words: the ADRs, the migrations, the post
# published before the word went; and the tests, whose names nobody outside reads.
set -euo pipefail
cd "${1:-$(dirname "${BASH_SOURCE[0]}")/..}"
found=0
refuse() { # <pattern> <pathspec>...
  local pattern="$1" lines status=0
  shift
  lines="$(git grep -n -i -P "$pattern" -- "$@" ':!:*.spec.ts' ':!:*.test.ts' ':!:*.test.tsx' ':!:*package-lock.json')" || status=$?
  # 1 is no match; more, a grep that didn't look, which must not read as none.
  [ "$status" -le 1 ] || { echo "git grep failed ($status)" >&2; exit 2; }
  [ -n "$lines" ] || return 0
  printf '%s\n' "$lines" >&2
  found=1
}
refuse '\bbeta\b' www/site www/blog www/docs/src www/README.md FE/src admin/src BE/src BE/.env.example \
  ':!:BE/src/migrations' ':!:www/blog/content/2026-12-25-cold-starts'
refuse "\\b(the|in|on|a|an|its|our|this|during|after|small|public|open) beta\\b|\\bbeta('s|’s)? (plan|server|limits?|users?|test|phase|version of FF)|\\bbeta's\\b" \
  cli/src cli/templates README.md docs deploy ':!:docs/adr'
[ "$found" -eq 0 ] || { echo "say what is true today instead of naming a beta: www/docs/src/limits.md has what FF doesn't do yet" >&2; exit 1; }
