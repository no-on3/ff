#!/usr/bin/env python3
"""The visit counter's code, www/analytics.html, put into every page of a built site (standard library only).

The code is Google Tag Manager's, as Google gives it, and it goes right after a page's charset line, as high in the
head as Google asks for. The three sites are built by three tools (plain files, Zola, mdBook), so the code is kept
in one file and added to what they built, where no page can be left out.

A page without a charset line has no head to put the code in, and a page that already loads Tag Manager would count
a visit twice: either one stops the run, with no page written.

Usage: hack/site-analytics.py <site folder>   (exit 1 on such a page)
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

CODE = Path(__file__).resolve().parent.parent / "www" / "analytics.html"
CHARSET = re.compile(r"^([ \t]*)<meta charset=[^>]*>[ \t]*$", re.IGNORECASE | re.MULTILINE)
LOADED = "googletagmanager.com"


def with_code(page: str, code: str) -> str | None:
    """The page with the code after its charset line, at that line's indent; None when it has no such line."""
    line = CHARSET.search(page)
    if line is None:
        return None
    indented = "".join(f"{line.group(1)}{row}\n" for row in code.splitlines())
    return f"{page[: line.end()]}\n{indented.rstrip(chr(10))}{page[line.end() :]}"


def main() -> int:
    if len(sys.argv) != 2 or not Path(sys.argv[1]).is_dir():
        print("usage: hack/site-analytics.py <site folder>", file=sys.stderr)
        return 2
    site = Path(sys.argv[1])
    code = CODE.read_text(encoding="utf-8")
    pages, problems = {}, []
    for path in sorted(site.rglob("*.html")):
        page = path.read_text(encoding="utf-8")
        name = path.relative_to(site)
        if LOADED in page:
            problems.append(f"{name} already loads Tag Manager: it would count a visit twice")
            continue
        counted = with_code(page, code)
        if counted is None:
            problems.append(f"{name} has no charset line, where the visit counter's code goes")
            continue
        pages[path] = counted
    if problems:
        print("\n".join(problems), file=sys.stderr)
        print("the visit counter: no page written", file=sys.stderr)
        return 1
    for path, counted in pages.items():
        path.write_text(counted, encoding="utf-8")
    print(f"the visit counter: in {len(pages)} page(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
