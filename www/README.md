# FF's website

FF's landing page, `https://www.ffunc.cloud`: one static page, no build, no script but the few lines that draw the bar's border once the page scrolls. FF serves it as it serves a customer's site: it is the site of the bucket `ff-www`, in the account "FF downloads", beside the downloads site ([the development server](../deploy/dev-server/README.md#the-website)).

| File | What it is |
|---|---|
| `site/index.html` | The page |
| `site/404.html` | The page for an address the site hasn't |
| `site/assets/site.css` | Its style: the console's colors, type and shapes ([the console's design plan](../docs/console-design-plan.md)) |
| `site/assets/fonts/` | Geist and Geist Mono, the console's fonts: their Latin variable files from `@fontsource-variable` 5.3.0, under the SIL Open Font License (`OFL.txt`) |
| `site/assets/tunisia.svg` | Tunisia in dots, drawn by `map.py` |
| `site/assets/og.png` | The image a link to the page shows, 1200 by 630, drawn from `og.html` |
| `site/favicon.svg` | FF's mark, as the console's bar shows it |
| `map.py` | Draws `tunisia.svg` from Natural Earth's outline of Tunisia (1:110m, in the public domain): 812 dots on a grid of an eighth of a degree |
| `og.html` | The share image's page |

## Its facts

Every number and name on the page is FF's, from where FF keeps it; when one of these changes, the page changes with it:
- **Lambda's prices in dinars, the free tier and the rate:** the price book, `BE/src/migrations/1792235773406-PriceBooks.ts`, AWS's US East prices at the Central Bank of Tunisia's rate of 14 October 2026, 3.0080 TND per US dollar. A new book changes the hero's card, the pricing section's four numbers and its fine print, and `og.html` if its line changes.
- **Paying:** credit bought by bank transfer against a pro-forma with 19% VAT, invoices in French, no card: the [getting-started guide](../docs/getting-started.md)'s billing.
- **The services and their AWS counterparts, the runtimes (Node.js 24, Python 3.13), PostgreSQL 18, the commands:** the guide and [`cli/README.md`](../cli/README.md).
- **Installing `ff`:** the downloads site's two install scripts.

Its buttons ask for an account by e-mail, to `hello@ffunc.cloud`, at OVH's mail for the domain: the development server's console sends its e-mail to Mailpit alone, so a visitor who signed up there would wait for a confirmation that never comes. "Sign in" leads to that console, for the accounts already open; "Download ff" and "FF's status" to the server's downloads site and status page.

## Changing it

- **The page:** open `site/index.html` in a browser; it needs no server. Check it at a phone's width too.
- **The map:** `python3 www/map.py`.
- **The share image,** after a change to `og.html` or to the style it borrows:

  ```bash
  google-chrome --headless=new --hide-scrollbars --force-device-scale-factor=1 --window-size=1200,630 \
    --screenshot="$PWD/www/site/assets/og.png" "file://$PWD/www/og.html"
  ```

## Deploying it

By hand, with an API key of the account "FF downloads", `storage:read` and `storage:write` (the development server's [downloads site](../deploy/dev-server/README.md#the-downloads-site) says who keeps it):

```bash
FF_ENDPOINT=https://api.dev.ffunc.cloud FF_TOKEN=<the key> ff sites deploy ff-www www/site
```

It uploads the files whose content changed, pages last, and deletes those the folder no longer has. The site's own address, `https://ff-www.site.dev.ffunc.cloud`, shows it at once, with a certificate from the server proxy's own authority. Made on 2026-12-17: `ff buckets create ff-www`, `ff sites deploy ff-www www/site`, then `ff sites domains add ff-www www.ffunc.cloud`.

## Its domain

`www.ffunc.cloud` is a CNAME to `ff-www.site.dev.ffunc.cloud`, which proves the domain to FF as a customer's is proved (`ff sites domains verify ff-www www.ffunc.cloud`). The bare name, `ffunc.cloud`, is an A record to the server's address, which the proxy answers with a permanent redirect to `www`, the path kept; its MX and SPF records are OVH's mail's, and stay. The proxy gives both names their certificates from Let's Encrypt ([`ff.caddy`](../deploy/dev-server/ff.caddy)), and `server.sh` waits for them, so both records must exist before the server installs a commit that has them.
