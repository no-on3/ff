# Static sites

FF serves the site your frontend builds (`index.html`, its scripts, its images) from a bucket, **as S3's website hosting and CloudFront** do: over HTTPS, at an address of FF's or at your own domain.

| | FF | AWS |
|---|---|---|
| A site | A bucket with S3's website configuration: its index document, its error document | The same on S3, with CloudFront in front for HTTPS and domains |
| Its address | `https://<bucket>.site.dev.ffunc.cloud/` | CloudFront's, `d….cloudfront.net` |
| Single-page apps | A setting of the site: a path with no file answers `index.html` | CloudFront's custom error responses |
| Publishing | `ff sites deploy`, or `aws s3 sync` | `aws s3 sync` |
| What is public | The site alone, to read; the bucket's S3 API stays signed | A bucket policy, or CloudFront alone |
| Limits on the beta | 10 GB sent a month by the account's sites together | None |
| Billing | As the bucket: its storage, and each visit as one GET request | S3's storage, CloudFront's requests and data |

## Publish a site

Take the folder your frontend builds, `./dist` for example:

```bash
ff buckets create my-shop
ff sites deploy my-shop ./dist --spa
# ./dist deployed to my-shop, made a site: 14 files uploaded, 0 files unchanged, 0 files deleted
# https://my-shop.site.dev.ffunc.cloud
```

`ff sites deploy` uploads the files whose content changed, the pages last, deletes those the folder no longer has (unless `--keep`), and makes the bucket a site if it isn't one. Run it again after each build.

- **`--spa`** is for a single-page app: its routes answer `index.html`.
- **Caching:** a file whose name carries a fingerprint, as Vite and other bundlers name them (`app-3f9c2a1e.js`), is kept a year by browsers. The others are checked again at each visit.
- **The error page** is `404.html`, if the folder has one.

The bucket's name is in the site's address, and is unique across FF: choose it as you would a subdomain.

> [!NOTE]
> **On the beta server**, a site's address answers with a certificate browsers don't know, so a browser warns before it shows the page: [the beta's limits](beta.md#certificates). At [a domain of yours](#your-own-domain), it has a public one.

## A page that calls a function

A page at one address that calls a function at another needs the function's CORS to let it in:

```bash
ff url enable my-api --auth none --cors-origin https://my-shop.site.dev.ffunc.cloud
```

The `site-with-api` [template](templates.md) is a page and its API set up this way.

## Your own domain

```bash
ff sites domains add my-shop www.example.tn
# CNAME www.example.tn my-shop.site.dev.ffunc.cloud
ff sites domains verify my-shop www.example.tn
```

Publish the CNAME record at your DNS, then verify: the site answers at your domain over HTTPS, with a public certificate of its own, made at the first visit, which waits a few seconds for it.

A bare domain, `example.tn`, can't be a CNAME: for it, `ff` shows a TXT record that proves the domain is yours and an A record to FF's address. Add both names, `example.tn` and `www.example.tn`, for the site to answer at both. The beta plan has 5 domains, sites' and functions' together.

## Its life

- **Metrics:** `ff sites metrics my-shop`: its requests, the bytes it sent, its share of errors.
- **Stop serving it:** `ff sites remove my-shop`. The address stops answering; the files stay, private.

## Moving to S3 and CloudFront

`ff export` writes a CloudFormation template with the bucket, the distribution and the error responses, and the upload with the same cache headers: see [Moving to AWS](moving-to-aws.md).
