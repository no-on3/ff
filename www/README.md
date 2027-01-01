# FF's website and its documentation

Two static sites, each served by FF as it serves a customer's site: the landing page, below, with [its blog](#the-blog) at `/blog/`, built from `blog/`, and [the documentation site](#the-documentation-site), `https://docs.ffunc.cloud`, built from `docs/`. Every page of both [counts its visits](#counting-visits).

## The landing page

FF's landing page, `https://www.ffunc.cloud`: one static page, no build, no script but the few lines that draw the bar's border once the page scrolls and [the visit counter's code](#counting-visits), which the site's build adds; the blog, which Zola builds, goes into its `blog/` folder when the site is put together for a deploy. FF serves it as it serves a customer's site: it is the site of the bucket `ff-www`, in the account "FF downloads", beside the downloads site ([the development server](../deploy/dev-server/README.md#the-website)).

| File | What it is |
|---|---|
| `site/index.html` | The page |
| `site/404.html` | The page for an address the site hasn't |
| `site/assets/site.css` | Its style: the console's colors, type and shapes (the console's design plan) |
| `site/assets/fonts/` | Geist and Geist Mono, the console's fonts: their Latin variable files from `@fontsource-variable` 5.3.0, under the SIL Open Font License (`OFL.txt`) |
| `site/assets/tunisia.svg` | Tunisia in dots, drawn by `map.py` |
| `site/assets/og.png` | The image a link to the page shows, 1200 by 630, drawn from `og.html` |
| `site/favicon.svg` | FF's mark, as the console's bar shows it |
| `map.py` | Draws `tunisia.svg` from Natural Earth's outline of Tunisia (1:110m, in the public domain): 812 dots on a grid of an eighth of a degree |
| `og.html` | The share image's page |

### Its facts

Every number and name on the page is FF's, from where FF keeps it; when one of these changes, the page changes with it:
- **The prices and the free running time:** the price book, FF's own prices: running time's and storage's in `BE/src/migrations/1793780000000-OwnPrices.ts`, the requests' and what is free each month in `BE/src/migrations/1793800000000-ServerPrices.ts`. A new book changes the hero's card, the pricing section's heading and numbers, the last section's heading and the docs' [prices](docs/src/billing.md).
- **Paying:** nothing charged today, and every account told by e-mail 30 days before that changes, as the docs' prices say; credit bought by bank transfer against a pro-forma with 19% VAT, invoices in French: the [getting-started guide](../docs/getting-started.md)'s billing. Payment by a Tunisian bank card is the plan the page announces, not built.
- **The services and their AWS counterparts, the runtimes (Node.js 24, Python 3.13), PostgreSQL 18, the commands:** the guide and [`cli/README.md`](../cli/README.md).
- **Installing `ff`:** the downloads site's two install scripts.

Its "Sign up" buttons lead to the console's sign-up address, `https://console.dev.ffunc.cloud/signup`, where the console opens the realm's sign-up form at once; its answer to "How do I get an account?" gives `hello@ffunc.cloud` for questions, at OVH's mail for the domain. Until 2026-12-18 they asked for an account by e-mail, as the development server's console sent its e-mail to Mailpit alone, so a visitor who signed up there would have waited for a confirmation that never came. "Sign in" leads to that console, for the accounts already open; "Download ff" and "FF's status" to the server's downloads site and status page.

### Changing it

- **The page:** open `site/index.html` in a browser; it needs no server, though its links to the blog, `/blog/`, lead nowhere from a file. Check it at a phone's width too.
- **The map:** `python3 www/map.py`.
- **The share image,** after a change to `og.html` or to the style it borrows:

  ```bash
  google-chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
    --screenshot="$PWD/www/site/assets/og.png" "file://$PWD/www/og.html"
  ```

### Deploying it

The site is put together first, `site/`'s files and the blog built into its `blog/` folder ([the blog](#the-blog)), then deployed by hand, with an API key of the account "FF downloads", `storage:read` and `storage:write` (the development server's [downloads site](../deploy/dev-server/README.md#the-downloads-site) says who keeps it):

```bash
hack/www-site.sh                  # the website, in hack/.www-site
FF_ENDPOINT=https://api.dev.ffunc.cloud FF_TOKEN=<the key> ff sites deploy ff-www hack/.www-site
```

It uploads the files whose content changed, pages last, and deletes those the folder no longer has: a deploy of `www/site` alone would take the blog down. The site's own address, `https://ff-www.site.dev.ffunc.cloud`, shows it at once. Made on 2026-12-17: `ff buckets create ff-www`, `ff sites deploy ff-www www/site`, then `ff sites domains add ff-www www.ffunc.cloud`.

### Its domain

`www.ffunc.cloud` is a CNAME to `ff-www.site.dev.ffunc.cloud`, which proves the domain to FF as a customer's is proved (`ff sites domains verify ff-www www.ffunc.cloud`). The bare name, `ffunc.cloud`, is an A record to the server's address, which the proxy answers with a permanent redirect to `www`, the path kept; its MX and SPF records are OVH's mail's, and stay. The proxy gives both names their certificates from Let's Encrypt ([`ff.caddy`](../deploy/dev-server/ff.caddy)), and `server.sh` waits for them, so both records must exist before the server installs a commit that has them.

## The blog

`https://www.ffunc.cloud/blog/`: how FF is built and run, in short technical posts, in English. Each post is a Markdown file in `blog/content`, which [Zola](https://www.getzola.org/) builds into pages in the website's look, with an Atom feed, `/blog/atom.xml`. No script but the visit counter's; the website's style for the bar, the fonts and the colors, and a few rules of its own for reading.

| File | What it is |
|---|---|
| `blog/zola.toml` | Zola's settings: the blog's address, title and description, the feed, the code's colors (`github-light`) |
| `blog/content/_index.md` | The list of posts, newest first |
| `blog/content/<date>-<name>.md` | A post; `<date>-<name>/index.md` when it has drawings or images, which sit beside it |
| `blog/templates/` | The pages: `base.html` (the bar and the footer), `index.html` (the list), `page.html` (a post), `anchor-link.html` (a heading's `#`), `components.html` (what a post's text can call: a drawing with its caption) |
| `blog/static/blog.css` | Its style, over the website's `site/assets/site.css` |
| `blog/share/<date>-<name>.html` | The page a post's share image is drawn from, in the website's style |

### Writing a post

A file in `blog/content`, named by its date and its address: `2027-01-05-cold-starts.md` would be the post of 5 January 2027 at `/blog/cold-starts/`. It starts with its front matter, in TOML:

```toml
title = "Cold starts"
description = "One line: the list of posts shows it, and so do a link's preview and the search engines."
# authors = ["Someone"]       # the FF team without it
# draft = true                # left out of the build until it is removed
# [extra]                     # the post's own picture in a link's preview, a file beside the post
# share_image = "share.png"
# share_image_alt = "What the picture shows, in a sentence."
```

between two lines of `+++`. The build stops on a post without its date or its description. Then Markdown: `##` and `###` for its parts (the title is the page's only `#`), fenced code with its language, which Zola colors, a link to another post by its file, `[the post](@/2027-01-05-cold-starts.md)`, which the build checks, and images beside the post when it becomes a folder (`blog/content/<date>-<name>/index.md` and its files).

A post's text is also a template, as Zola reads it since 0.23: `{{` and `{%` in it are Tera's, and a code sample that holds them goes between `{% raw %}` and `{% endraw %}`.

A drawing is an SVG file beside the post and one line in its text:

```text
{{ <figure file="cold-call.svg" caption="What it shows, in a sentence or two." /> }}
```

`blog/templates/components.html` draws the file into the page itself, where it takes the page's fonts, with its caption under it. The file needs a `<title>`, which a screen reader reads, its `width` and `height`, the size it has on a wide screen (a narrower one shrinks it, so a drawing full of text gets a small canvas and its letters stay readable on a phone), class names of its own, since its style reaches the whole page, and no empty line: Markdown would end the drawing there, so the build stops on one. A drawing that moves is animated by its own CSS, with no script. It rests on a picture that reads without the animation, which a reader who asked their system for less motion gets, and `animated={true}` in its line gives it a box that pauses it.

A link to a post shows the website's share image, unless the post has one of its own. That is a PNG beside the post, 1200 by 630, which the front matter's `[extra]` table names as `share_image`, with `share_image_alt`, a sentence that says what the picture shows. The build stops on a picture of another size, on a missing file and on a missing sentence. The picture is drawn as the website's is, from a page in `blog/share/` that borrows the website's style:

```bash
google-chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
  --screenshot="$PWD/www/blog/content/2026-12-25-cold-starts/share.png" \
  "file://$PWD/www/blog/share/2026-12-25-cold-starts.html"
```

A site that has shown a link before keeps the picture it read then, for some days. LinkedIn's Post Inspector and Facebook's Sharing Debugger read the page again when asked.

### Building it

```bash
hack/install-tools.sh zola        # once: Zola, pinned and checked, into hack/bin
hack/www-site.sh                  # the website and its blog, in hack/.www-site
python3 -m http.server -d hack/.www-site --bind 127.0.0.1 8000    # to read it at http://127.0.0.1:8000/blog/
hack/www-site.sh --drafts         # the same with the posts still marked as drafts, in hack/.www-site-drafts
python3 -m http.server -d hack/.www-site-drafts --bind 127.0.0.1 8000
```

The blog's pages reach the website's style and fonts by their path from the site's root, `/assets/`, so they are read through a server, never from a file. `hack/ci.sh static` builds it. A post is published when the website is [deployed](#deploying-it).

## The documentation site

`https://docs.ffunc.cloud`: how to use FF, for its customers, in English. Its pages are Markdown in `docs/src`, which [mdBook](https://rust-lang.github.io/mdBook/) builds into a static site with a contents list and a search. It links to FF's sites alone, never to this repository, which isn't always public.

| File | What it is |
|---|---|
| `docs/src/SUMMARY.md` | The contents list: a page is on the site once it is named here |
| `docs/src/*.md` | The pages: the quickstart, `ff local`, a tutorial, the templates, a page per service, the tools, moving to AWS, the prices, and FF's limits |
| `docs/book.toml` | mdBook's settings |
| `docs/theme/ff.css` | The website's look over mdBook's light theme: the console's colors, Geist and Geist Mono |
| `docs/theme/ff.js` | The bar's two links, to the website and the console |
| `docs/theme/fonts/fonts.css` | The two fonts' declarations; their files are `site/assets/fonts`', copied at each build |
| `docs/theme/favicon.svg` | A link to `site/favicon.svg` |

### Building it

```bash
hack/install-tools.sh mdbook      # once: mdBook, pinned and checked, into hack/bin
hack/docs-site.sh                 # the site, in hack/.docs-site
python3 -m http.server -d hack/.docs-site --bind 127.0.0.1 8000    # to read it at http://127.0.0.1:8000
```

The build fails when mdBook warns, and when a page links to a heading another page hasn't; `hack/ci.sh static` runs it, and `hack/check-docs.py` checks the pages' fences, tables and links to one another with the repository's other documents.

### Its facts

The pages say what `ff` does and what the development server is, from where FF keeps each fact. When one of these changes, the pages change with it:
- **The commands and their flags:** `ff <command> --help`, and [`cli/README.md`](../cli/README.md). The files `ff init` writes are named in the tutorial and in `templates.md`.
- **The Starter plan's limits,** in `limits.md` and each service's table: the plan's, as the migrations write it (`BE/src/plans/test-fixtures.ts` has them in one place).
- **The prices and the free running time,** in `billing.md` and each service's table: the price book, as [the landing page's](#its-facts). A test of the backend's, `BE/src/billing/price-page.spec.ts`, reads `billing.md`, the two pages that repeat a figure (`quickstart.md`, `functions.md`) and the landing page, and fails when a figure there isn't the book's.
- **The addresses:** the development server's, under `dev.ffunc.cloud` ([its README](../deploy/dev-server/README.md#reaching-it)); `theme/ff.js` has the console's.
- **What the development server doesn't do as production will,** in `limits.md`, with a note on the pages it touches (`email.md`, `databases.md`, `caches.md`): customers' mail handed to Mailpit, databases and caches reached by functions alone, no backup, and billing in shadow mode, the platform's setting at its default. Each of those sentences goes when the server changes.
- **How an account opens:** `quickstart.md`'s first step, the console's sign-up.

### Deploying it

By hand, as the landing page, with an API key of the account "FF downloads":

```bash
hack/docs-site.sh
FF_ENDPOINT=https://api.dev.ffunc.cloud FF_TOKEN=<the key> ff sites deploy ff-docs hack/.docs-site
```

It is the site of the bucket `ff-docs`, beside `ff-www`. Made on 2026-12-18: `ff buckets create ff-docs`, `ff sites deploy ff-docs hack/.docs-site`, then `ff sites domains add ff-docs docs.ffunc.cloud`. `docs.ffunc.cloud` is a CNAME to `ff-docs.site.dev.ffunc.cloud`, which proves the domain to FF, and the server's proxy gives it its certificate from Let's Encrypt, in the block of [`ff.caddy`](../deploy/dev-server/ff.caddy) that has `www`; `server.sh` waits for it with the others.

## Counting visits

Every page of the landing page, the blog and the documentation site loads Google Tag Manager, the container `GTM-MR6HC5PQ`, which holds a Google Analytics tag. What is counted, and where the figures are read, is set in Tag Manager and in Google Analytics.

| File | What it is |
|---|---|
| `analytics.html` | The code, as Tag Manager gives it for a page's head |
| [`../hack/site-analytics.py`](../hack/site-analytics.py) | Puts the code into every page of a built site, right after the page's charset line; `hack/test-site-analytics.sh` tests it, in `hack/ci.sh static` |

`hack/www-site.sh` and `hack/docs-site.sh` run it at the end of a build. The three sites are built by three tools, so the code is kept in one file and added to what they built, where no page can be left out: a page that can't take it fails the build. A change to `analytics.html` reaches the visitors when both sites are deployed again.

A page counts once it is deployed. The landing page opened from its file has no counter, and a build with the blog's drafts gets none. A built site read on the machine that made it does count, under the host name `127.0.0.1`.

The pages show no notice about cookies and ask no consent before the code loads.
