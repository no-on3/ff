+++
title = "How this blog is built"
description = "Markdown files in the repository, one pinned binary to build them, and FF serving the result the way it serves a customer's site."
+++

This blog is where we write down how FF is built and run: the choices behind a feature, the tools we used, and what we learned along the way. Posts here are short and technical. The first one is about the blog itself, because it is a small example of how we like to do things.

## Markdown in the repository

Each post is a Markdown file in `www/blog/content/`, next to the website and the documentation. A post starts with a few lines of front matter:

```text
+++
title = "How this blog is built"
description = "One line, shown in the list of posts and in a link's preview."
+++
```

The file's name carries the date and the address: `2026-12-21-how-this-blog-is-built.md` is published on 21 December 2026 at `/blog/how-this-blog-is-built/`. A post that isn't ready gets `draft = true` and stays out of the build.

## One binary to build it

[Zola](https://www.getzola.org/) turns the files into HTML. It is a single binary with no runtime to install, it highlights code, and it writes the Atom feed. Our tool installer pins its version and checks the download's SHA-256 before it runs anything, as it does for mdBook, which builds [the documentation](https://docs.ffunc.cloud/).

The blog has no JavaScript. It borrows the website's stylesheet for the bar, the fonts and the colors, and adds a few rules of its own for reading.

## Served by FF

The website, with the blog in its `blog/` folder, is a static site in an FF bucket. It goes up with the same command a customer uses for theirs:

```bash
ff sites deploy ff-www hack/.www-site
```

The command uploads the files whose content changed, the pages last, and removes the ones the folder no longer has. Running our own site on FF is one more way of finding what a customer would run into before they do.

New posts will be listed [here](@/_index.md), and in the [feed](https://www.ffunc.cloud/blog/atom.xml).
