# Deploy from a CI

A CI deploys your app at each push with an API key and one command, `ff deploy template.yaml`. FF serves a ready job for each of two CIs:

| CI | The job | Where it goes in your repository |
|---|---|---|
| GitHub Actions | <https://get.dev.ffunc.cloud/ci/github-actions.yml> | `.github/workflows/deploy.yml` |
| GitLab CI | <https://get.dev.ffunc.cloud/ci/gitlab-ci.yml> | `.gitlab-ci.yml` |

Each installs `ff`, checked as on your machine, then deploys the repository's `template.yaml` at each push to its main branch.

## 1. Make a key for the CI

As an owner of the account, logged in:

```bash
ff api-keys create --name github --expires 90d \
  --scopes stacks:read,stacks:write,functions:read,functions:write
```

The key is printed once. A template with buckets needs `storage:read` and `storage:write` too; one with queues, `queues:read` and `queues:write`.

## 2. Give the CI its three settings

| Name | Kind | Value |
|---|---|---|
| `FF_TOKEN` | A secret | The key |
| `FF_ENDPOINT` | A variable | `https://api.dev.ffunc.cloud` |
| `FF_DOWNLOADS_URL` | A variable | `https://get.dev.ffunc.cloud` |

With GitHub's own tool, from the app's repository:

```bash
gh secret set FF_TOKEN                   # asks for the key
gh variable set FF_ENDPOINT --body https://api.dev.ffunc.cloud
gh variable set FF_DOWNLOADS_URL --body https://get.dev.ffunc.cloud
```

On GitLab, the same three under Settings, CI/CD, Variables, with `FF_TOKEN` masked.

## 3. Push

The job runs `ff deploy template.yaml --yes`: what the template no longer has is deleted, as `sam deploy` does. It prints the stack's outputs, your function's address among them.

## When it fails

The job fails with `ff`'s exit code and its message, so a refusal by the account reads as one, not as a bug in your app:

| Code | What happened |
|---|---|
| 2 | The command or the template is wrong |
| 3 | The settings, the connection, or the API |
| 4 | A function didn't become ready: its code can't load |
| 6 | The account refused: no credit, the key's scopes, the plan's rate |

## Any other CI

The two jobs are short. Anywhere else, the same three steps work: install `ff` with the install script, put the key in `FF_TOKEN` and the address in `FF_ENDPOINT`, run `ff deploy`. `--output json` gives the result as one document for the next step to read.
