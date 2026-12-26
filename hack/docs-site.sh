#!/usr/bin/env bash
# The documentation site's folder, https://docs.ffunc.cloud's, built from www/docs by mdBook as hack/install-tools.sh
# pins it: the pages, mdBook's scripts and style, FF's own (www/docs/theme), the website's two fonts beside the
# style that names them, so that both sites serve the same files, and the visit counter's code in every page
# (hack/site-analytics.py). Refused, with nothing built, when mdBook isn't installed or the folder holds something
# else than a site built here; failed when mdBook warns, as it does of a page the contents list names and the folder
# lacks, when a page links to a heading another page hasn't, or when a page can't take the counter's code.
#   hack/docs-site.sh [<site folder>]     hack/.docs-site (git-ignored) without one
set -euo pipefail
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ $# -le 1 ] || { echo "usage: hack/docs-site.sh [<site folder>]" >&2; exit 2; }
site="${1:-$repo/hack/.docs-site}"
mdbook="${FF_TOOLS_BIN:-$repo/hack/bin}/mdbook"
refuse() { echo "no documentation site built: $*" >&2; exit 1; }

[ -x "$mdbook" ] || refuse "mdbook isn't installed (hack/install-tools.sh mdbook)"
# mdBook empties the folder it builds into: only one a build made, which its contents page marks, is built into again.
if [ -e "$site" ]; then
  [ -d "$site" ] || refuse "$site isn't a folder"
  [ -z "$(ls -A "$site")" ] || [ -f "$site/toc.html" ] || refuse "$site holds something else than a site built here"
fi
mkdir -p "$site"
site="$(cd "$site" && pwd)" # mdBook reads a relative folder from the book's, not from here

log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"$mdbook" build "$repo/www/docs" --dest-dir "$site" >"$log" 2>&1 || { cat "$log" >&2; echo "mdbook failed" >&2; exit 1; }
if grep -E 'WARN|ERROR' "$log" >/dev/null; then
  cat "$log" >&2
  echo "mdbook warned: a warning is a page that reads wrong" >&2
  exit 1
fi

# A link to a page's heading, [text](page.md#heading): mdBook builds it whether or not the heading is there, and
# hack/check-docs.py checks the file alone. Each is looked for in the page built, where the heading's id is.
missing=0
while IFS=: read -r from link; do
  page="${link%%#*}" heading="${link#*#}"
  [ -n "$page" ] || page="$(basename "$from")"
  grep -F "id=\"$heading\"" "$site/${page%.md}.html" >/dev/null 2>&1 ||
    { echo "$from links to $link, a heading ${page} hasn't" >&2; missing=1; }
done < <(cd "$repo/www/docs/src" && grep -o -H '](\([a-z0-9-]*\.md\)\?#[^)]*)' -- *.md | sed 's/:](/:/; s/)$//')
[ "$missing" -eq 0 ] || exit 1

rm -f "$site/.nojekyll" # GitHub Pages' marker, which no one reads here
cp "$repo"/www/site/assets/fonts/geist-latin-wght-normal.woff2 "$repo"/www/site/assets/fonts/geist-mono-latin-wght-normal.woff2 \
  "$repo"/www/site/assets/fonts/OFL.txt "$site/fonts/"
python3 "$repo/hack/site-analytics.py" "$site"
echo "the documentation site: $site ($(find "$site" -name '*.html' | wc -l | tr -d ' ') pages)"
