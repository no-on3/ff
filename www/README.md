# FF's website and its documentation

Two static sites, each served by FF as it serves a customer's site: the landing page, below, and [the documentation site](#the-documentation-site), `https://docs.ffunc.cloud`, built from `docs/`.

## The landing page

FF's landing page, `https://www.ffunc.cloud`: one static page, no build, no script but the few lines that draw the bar's border once the page scrolls. FF serves it as it serves a customer's site: it is the site of the bucket `ff-www`, in the account "FF downloads", beside the downloads site ([the development server](../deploy/dev-server/README.md#the-website)).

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
- **Lambda's prices in dinars, the free tier and the rate:** the price book, `BE/src/migrations/1792235773406-PriceBooks.ts`, AWS's US East prices at the Central Bank of Tunisia's rate of 14 October 2026, 3.0080 TND per US dollar. A new book changes the hero's card, the pricing section's four numbers and its fine print, and `og.html` if its line changes.
- **Paying:** nothing charged during the beta, as the docs' page on the beta says; credit bought by bank transfer against a pro-forma with 19% VAT, invoices in French: the [getting-started guide](../docs/getting-started.md)'s billing. Payment by a Tunisian bank card is the plan the page announces, not built: it follows the beta's feedback, the user's word of 2026-12-18.
- **The services and their AWS counterparts, the runtimes (Node.js 24, Python 3.13), PostgreSQL 18, the commands:** the guide and [`cli/README.md`](../cli/README.md).
- **Installing `ff`:** the downloads site's two install scripts.

Its "Sign up" buttons lead to the console's sign-up address, `https://console.dev.ffunc.cloud/signup`, where the console opens the realm's sign-up form at once; its answer to "How do I get an account?" gives `hello@ffunc.cloud` for questions, at OVH's mail for the domain. Until 2026-12-18 they asked for an account by e-mail, as the development server's console sent its e-mail to Mailpit alone, so a visitor who signed up there would have waited for a confirmation that never came. "Sign in" leads to that console, for the accounts already open; "Download ff" and "FF's status" to the server's downloads site and status page.

### Changing it

- **The page:** open `site/index.html` in a browser; it needs no server. Check it at a phone's width too.
- **The map:** `python3 www/map.py`.
- **The share image,** after a change to `og.html` or to the style it borrows:

  ```bash
  google-chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
    --screenshot="$PWD/www/site/assets/og.png" "file://$PWD/www/og.html"
  ```

### Deploying it

By hand, with an API key of the account "FF downloads", `storage:read` and `storage:write` (the development server's [downloads site](../deploy/dev-server/README.md#the-downloads-site) says who keeps it):

```bash
FF_ENDPOINT=https://api.dev.ffunc.cloud FF_TOKEN=<the key> ff sites deploy ff-www www/site
```

It uploads the files whose content changed, pages last, and deletes those the folder no longer has. The site's own address, `https://ff-www.site.dev.ffunc.cloud`, shows it at once, with a certificate from the server proxy's own authority. Made on 2026-12-17: `ff buckets create ff-www`, `ff sites deploy ff-www www/site`, then `ff sites domains add ff-www www.ffunc.cloud`.

### Its domain

`www.ffunc.cloud` is a CNAME to `ff-www.site.dev.ffunc.cloud`, which proves the domain to FF as a customer's is proved (`ff sites domains verify ff-www www.ffunc.cloud`). The bare name, `ffunc.cloud`, is an A record to the server's address, which the proxy answers with a permanent redirect to `www`, the path kept; its MX and SPF records are OVH's mail's, and stay. The proxy gives both names their certificates from Let's Encrypt ([`ff.caddy`](../deploy/dev-server/ff.caddy)), and `server.sh` waits for them, so both records must exist before the server installs a commit that has them.

## The documentation site

`https://docs.ffunc.cloud`: how to use FF, for its customers, in English. Its pages are Markdown in `docs/src`, which [mdBook](https://rust-lang.github.io/mdBook/) builds into a static site with a contents list and a search. It links to FF's sites alone, never to this repository, which isn't always public.

| File | What it is |
|---|---|
| `docs/src/SUMMARY.md` | The contents list: a page is on the site once it is named here |
| `docs/src/*.md` | The pages: the quickstart, `ff local`, a tutorial, the templates, a page per service, the tools, moving to AWS, the prices, and the beta's limits |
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
- **The beta plan's limits,** in `beta.md` and each service's table: the plan's, as the migrations write it (`BE/src/plans/test-fixtures.ts` has them in one place).
- **The prices, the free tiers and the rate,** in `billing.md`: the price book, as [the landing page's](#its-facts).
- **The addresses:** the development server's, under `dev.ffunc.cloud` ([its README](../deploy/dev-server/README.md#reaching-it)); `theme/ff.js` has the console's.
- **What the development server doesn't do as production will,** in `beta.md`, with a note on the pages it touches (`quickstart.md`, `tutorial-rest-api.md`, `sites.md`, `email.md`, `databases.md`, `caches.md`): functions' addresses, sites and buckets' hosts certified by the proxy's own authority, customers' domains not routed, customers' mail handed to Mailpit, databases and caches reached by functions alone, no backup, and billing in shadow mode, the platform's setting at its default. Each of those sentences goes when the server changes.
- **How an account opens:** `quickstart.md`'s first step, the console's sign-up.

### Deploying it

By hand, as the landing page, with an API key of the account "FF downloads":

```bash
hack/docs-site.sh
FF_ENDPOINT=https://api.dev.ffunc.cloud FF_TOKEN=<the key> ff sites deploy ff-docs hack/.docs-site
```

It is the site of the bucket `ff-docs`, beside `ff-www`. Made on 2026-12-18: `ff buckets create ff-docs`, `ff sites deploy ff-docs hack/.docs-site`, then `ff sites domains add ff-docs docs.ffunc.cloud`. `docs.ffunc.cloud` is a CNAME to `ff-docs.site.dev.ffunc.cloud`, which proves the domain to FF, and the server's proxy gives it its certificate from Let's Encrypt, in the block of [`ff.caddy`](../deploy/dev-server/ff.caddy) that has `www`; `server.sh` waits for it with the others.
