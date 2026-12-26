#!/usr/bin/env bash
# hack/site-analytics.py, on small sites of its own: the visit counter's code once in every page, right after the
# charset line, other files untouched; a page with no such line, or one that already loads the counter, named, with
# no page written. In a second or so.
#   hack/test-site-analytics.sh
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
adder="$here/site-analytics.py"
code="$here/../www/analytics.html"
work="$(mktemp -d)"
source "$here/lib/checks.sh"
on_exit 'rm -rf "$work"'
page() { printf '%s\n' '<!doctype html>' '<html lang="en">' '  <head>' "$1" '    <title>A page</title>' '  </head>' '  <body></body>' '</html>'; }
loads() { grep -c 'googletagmanager.com/gtm.js' "$1" || true; }

mkdir -p "$work/site/blog/post" "$work/site/assets"
page '    <meta charset="utf-8" />' >"$work/site/index.html"
page '    <meta charset="UTF-8">' >"$work/site/blog/post/index.html"
echo 'body { margin: 0; }' >"$work/site/assets/site.css"
cp "$work/site/assets/site.css" "$work/site.css.before"
check "two pages, counted" "the visit counter: in 2 page(s)" "$(python3 "$adder" "$work/site")"
check "the first page loads the counter once" "1" "$(loads "$work/site/index.html")"
check "a page in a folder, with mdBook's spelling of the line, loads it once" "1" "$(loads "$work/site/blog/post/index.html")"
check "the code follows the charset line, at its indent" '    <!-- Google Tag Manager -->' "$(sed -n '5p' "$work/site/index.html")"
check "all of the code is there, as the file has it" "$(sed 's/^/    /' "$code")" "$(sed -n "5,$((4 + $(wc -l <"$code")))p" "$work/site/index.html")"
check "the rest of the page follows" '    <title>A page</title>' "$(sed -n "$((5 + $(wc -l <"$code")))p" "$work/site/index.html")"
check "a file that is no page is left as it was" "0" "$(cmp -s "$work/site/assets/site.css" "$work/site.css.before"; echo $?)"

check "a second run refuses" "1" "$(python3 "$adder" "$work/site" >/dev/null 2>&1; echo $?)"
check "and names a page that already loads the counter" "index.html already loads Tag Manager: it would count a visit twice" \
  "$(python3 "$adder" "$work/site" 2>&1 >/dev/null | grep '^index.html' || true)"
check "which then still loads it once" "1" "$(loads "$work/site/index.html")"

mkdir -p "$work/bare"
page '    <meta charset="utf-8" />' >"$work/bare/good.html"
page '    <meta name="viewport" content="width=device-width" />' >"$work/bare/headless.html"
check "a page without a charset line refuses the site" "1" "$(python3 "$adder" "$work/bare" >/dev/null 2>&1; echo $?)"
check "and is named" "headless.html has no charset line, where the visit counter's code goes" \
  "$(python3 "$adder" "$work/bare" 2>&1 >/dev/null | grep '^headless' || true)"
check "with no page written, the good one included" "0" "$(loads "$work/bare/good.html")"

check "no folder: the usage, and status 2" "2" "$(python3 "$adder" "$work/nothing" >/dev/null 2>&1; echo $?)"

checks_done site-analytics
