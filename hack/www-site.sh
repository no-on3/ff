#!/usr/bin/env bash
# The website's folder, https://www.ffunc.cloud's, as `ff sites deploy` uploads it: www/site's files as they are, and the
# blog, built from www/blog by Zola as hack/install-tools.sh pins it, in its blog/ folder, then the visit counter's code
# in every page (hack/site-analytics.py). Refused, with nothing built, when Zola isn't installed or the folder holds
# something else than a site built here; failed when Zola fails, as it does on a post without its date or its
# description, and when a page can't take the counter's code.
#   hack/www-site.sh [--drafts] [<site folder>]     hack/.www-site (git-ignored) without a folder
# With --drafts the posts still marked as drafts are built too, to be read before they are published: into
# hack/.www-site-drafts (git-ignored), a folder of its own, so that a deploy of hack/.www-site never publishes one.
# That build is read on the machine that made it, so it gets no counter and counts no visit.
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
drafts=()
folder="$repo/hack/.www-site"
if [ "${1:-}" = --drafts ]; then
  drafts=(--drafts)
  folder="$repo/hack/.www-site-drafts"
  shift
fi
[ $# -le 1 ] || { echo "usage: hack/www-site.sh [--drafts] [<site folder>]" >&2; exit 2; }
site="${1:-$folder}"
zola="${FF_TOOLS_BIN:-$repo/hack/bin}/zola"
refuse() { echo "no website built: $*" >&2; exit 1; }

[ -x "$zola" ] || refuse "zola isn't installed (hack/install-tools.sh zola)"
# The folder is emptied before each build: only one a build made, which the blog's feed marks, is emptied.
if [ -e "$site" ]; then
  [ -d "$site" ] || refuse "$site isn't a folder"
  [ -z "$(ls -A "$site")" ] || [ -f "$site/blog/atom.xml" ] || refuse "$site holds something else than a site built here"
fi
rm -rf "$site"
mkdir -p "$site"
site="$(cd "$site" && pwd)"

cp -R "$repo/www/site/." "$site/"
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"$zola" --root "$repo/www/blog" build ${drafts[@]+"${drafts[@]}"} --output-dir "$site/blog" >"$log" 2>&1 ||
  { cat "$log" >&2; echo "zola failed" >&2; exit 1; }
# Zola's page for a missing address: the website has its own, for every path.
rm -f "$site/blog/404.html"
[ ${#drafts[@]} -ne 0 ] || python3 "$repo/hack/site-analytics.py" "$site"
posts="$(find "$site/blog" -mindepth 2 -name index.html | wc -l | tr -d ' ')"
if [ ${#drafts[@]} -eq 0 ]; then
  echo "the website: $site (the blog: $posts published)"
else
  echo "the website, with the blog's drafts: $site (the blog: $posts posts)"
fi
