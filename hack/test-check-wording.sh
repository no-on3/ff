#!/usr/bin/env bash
# hack/check-wording.sh, on a small repository of its own: a line that calls FF a beta is refused and printed with its
# file, in each kind of file people read; an alias's name, history, the tests and Kubernetes' versions are let through.
# In a second or so.
#   hack/test-check-wording.sh
set -euo pipefail
script="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/check-wording.sh"
work="$(mktemp -d)"
source "$(dirname "${BASH_SOURCE[0]}")/lib/checks.sh"
on_exit 'rm -rf "$work"'

repo="$work/repo"
wording() { # [<file> <line>]...: the check's exit status on a repository of these files alone, and the files it names
  local status=0
  rm -rf "$repo"
  git init -q "$repo"
  while [ $# -gt 0 ]; do
    mkdir -p "$repo/$(dirname "$1")"
    printf '%s\n' "$2" >"$repo/$1"
    shift 2
  done
  git -C "$repo" add -A
  "$script" "$repo" >"$work/out" 2>&1 || status=$?
  echo "$status$(sed -nE 's/^([^: ]+):1:.*/ \1/p' "$work/out" | sort | tr -d '\n')"
}

check "nothing to refuse" 0 "$(wording www/site/index.html 'FF runs on one server today.')"
check "the website, the docs' pages, the console, the API: any use" \
  "1 BE/src/a.ts FE/src/A.tsx www/docs/src/a.md www/site/index.html" \
  "$(wording www/site/index.html '<b>Beta</b>' www/docs/src/a.md 'Limits on the beta' FE/src/A.tsx 'During the beta, we approve' BE/src/a.ts "example: 'beta'")"
check "ff, the guides and the README: what names FF, its server or its plan so" \
  "1 README.md cli/src/a.rs cli/templates/a.md docs/guide.md" \
  "$(wording README.md 'FF is in beta' cli/src/a.rs '"The Beta plan allows 5"' cli/templates/a.md '64 MB on beta | the beta server' docs/guide.md "the beta's limits")"
check "an alias named beta, and Kubernetes' versions" 0 \
  "$(wording cli/src/a.rs 'the alias `beta` names version 2' docs/guide.md 'the function has no alias beta' deploy/k.yaml 'apiVersion: kustomize.config.k8s.io/v1beta1')"
check "the tests, the migrations, the decisions' records, a post published before" 0 \
  "$(wording BE/src/a.spec.ts "'beta'" FE/src/a.test.ts "'beta'" BE/src/migrations/1.ts "'beta'" docs/adr/1.md 'the beta plan' www/blog/content/2026-12-25-cold-starts/index.md "FF's beta")"
check "a new post is read" "1 www/blog/content/2027-01-01-new/index.md" "$(wording www/blog/content/2027-01-01-new/index.md 'our beta')"

checks_done check-wording
