# Moving to AWS

FF is built so that leaving is a change of settings, not of code. Your functions are Lambda's, your buckets S3's, your queues SQS's, your mail SES's. `ff export` writes what a move needs, from what your account holds.

```bash
ff export ./to-aws                                        # every function, queue and bucket
ff export ./to-aws --functions orders-api,orders-worker   # these, with the queues and buckets they use
```

## What the folder holds

| File | What it is |
|---|---|
| `template.yaml` | An AWS SAM template: each function with its role, its address, its schedules, the queues it reads; the queues; the buckets and their notifications |
| `template-before-copy.yaml` | The same without the buckets' notifications, for the first deploy, so that copying your files calls nothing |
| `terraform/` | The same for OpenTofu or Terraform, with the AWS provider: use this or the template, not both |
| `code/` | Each function's zip, as Lambda runs it |
| `secrets.template.env` | The values the template takes and the export doesn't write: your secrets, which FF never shows, a line each to fill in |
| `data/` | How each kind of resource moves, a page each, with your account's names in it: functions, databases, caches, mail, queues, sites, and a script that syncs your buckets' files |
| `MIGRATION.md` | The move's steps, in the order that works |
| `cost-estimate.md` | Your last three months at AWS's prices, an estimate |

## Check your code first

```bash
ff doctor ./orders            # a function's folder
ff doctor template.yaml       # a template
ff doctor --deployed          # the account: what still points at FF
```

`ff doctor` reads your code and names each line that works on FF and wouldn't on AWS Lambda, as `file:line: level: message`:

- **Errors** block a move: an FF API key in the code, or a folder over Lambda's 250 MB.
- **Warnings** are yours to judge: a variable only FF's runtime sets, one of FF's addresses written into the code, a file written outside `/tmp`, a TypeScript handler without its compiled JavaScript.

`ff doctor --deployed` looks at the account instead: an address that takes FF's keys, a domain on an address or a site, a function kept warm. With `--strict` it fails while anything still points at FF, which makes it the last check of a move.

## The order of a move

`MIGRATION.md` gives the steps for your account. In short:

1. **The data:** the database with `pg_dump` and `pg_restore`, the buckets' files with the sync script.
2. **The queues:** send to AWS's first, let FF finish what waits, then delete FF's.
3. **The functions:** deploy the template on AWS, with its schedules off, then turn FF's schedules off and AWS's on, so that none runs on both sides.
4. **The callers:** move each address and domain. FF serves each caller until it has moved.

Before you deploy, `sam validate --lint` in the folder checks the template; with Terraform, `tofu init && tofu validate` in `terraform/`.

## What each function may do on AWS

FF has no IAM, so the export writes each function's role from what the function's key used on FF, which FF notes each day, operation by operation: a bucket it read, a queue it sent to, an identity it sent mail from. A use FF never saw, such as a monthly job that hasn't run since, AWS will refuse until you add it to the function's policies. `MIGRATION.md` says which days the uses cover.

## What it costs there

```bash
ff usage --aws
```

The last three months as FF counted them, at AWS's prices in US dollars, next to FF's total: Lambda, RDS's storage, S3, SQS and SES, then what AWS bills and FF doesn't, such as a database's instance hours, a cache's nodes and data sent out. It is an estimate, and says what each line assumes.

## And back

The template `ff export` writes deploys on FF too, in another account: `ff deploy template.yaml --stack-name <name>`, with a name of yours for each bucket.
