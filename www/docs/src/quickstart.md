# Quickstart

A first function on FF, from nothing: about five minutes. You need a terminal, and nothing else installed.

## 1. Open an account

Sign up in the console, <https://console.dev.ffunc.cloud>, and confirm your e-mail address. A first function costs nothing: each month's first million requests are free, and no card is asked for. [Prices and credit](billing.md) has the rest.

## 2. Install `ff`

```bash
curl -fsSL https://get.dev.ffunc.cloud/install.sh | sh    # Linux and macOS: installs into ~/.local/bin
```

On Windows, in PowerShell:

```text
irm https://get.dev.ffunc.cloud/install.ps1 | iex
```

The script picks the build for your system, checks its SHA-256, and installs nothing when the check fails. Then:

```bash
ff version
```

## 3. Log in

Tell `ff` where FF is, once, then log in with your browser:

```bash
ff config set endpoint https://api.dev.ffunc.cloud
ff login       # prints an address and a code: open it, check the code, sign in, approve
ff whoami      # you, your account, and your role in it
```

Without the first line, `ff` looks for FF on your own machine and says it can't connect.

## 4. Write a function and deploy it

```bash
ff init hello --runtime nodejs      # or: --runtime python
cd hello
ff deploy function.ts               # function.py for Python
```

`ff init` writes three files: the function, an event to call it with, and a README. The function is AWS Lambda's handler:

```ts
export async function handler(event: { name?: string }, context: { awsRequestId: string }) {
  const name = event.name ?? 'world';
  console.log(`greeting ${name}`);
  return { message: `Hello ${name}`, requestId: context.awsRequestId };
}
```

`ff deploy` returns once the function runs.

## 5. Call it and read its log

```bash
ff invoke hello --data '{"name": "Ada"}'    # {"message": "Hello Ada", "requestId": "…"}
ff logs hello                                # greeting Ada
```

Change `function.ts`, run `ff deploy function.ts` again, and the new code answers. If the new code can't load, the old one stays in service and `ff` tells you why.

## 6. Give it a web address

```bash
ff url enable hello --auth none             # prints its address: https://<id>.fn.dev.ffunc.cloud/
ff invoke hello --http GET /                # a call through that address, as a browser makes it
```

The function now gets the request as Lambda's function URLs send it. Change the handler to read it and to answer as a web page does:

```ts
export async function handler(event: { rawPath: string; queryStringParameters?: { name?: string } }) {
  const name = event.queryStringParameters?.name ?? 'world';
  const body = `Hello ${name}, from ${event.rawPath}\n`;
  return { statusCode: 200, headers: { 'content-type': 'text/plain' }, body };
}
```

```bash
ff deploy function.ts
curl -k "https://<id>.fn.dev.ffunc.cloud/?name=Ada"
```

> [!NOTE]
> **On the beta server**, a function's address answers with a certificate that browsers and curl don't know: curl needs `-k`, and a browser warns before it shows the page. `ff invoke --http` needs neither. [The beta's limits](beta.md) says more.

## 7. Clean up

```bash
ff delete hello      # the function, its address, its history and its logs, after asking
```

## What next

- [Run an app on your laptop](local.md): the same function, and whole apps, in Docker on your machine.
- [Tutorial: a REST API with a database](tutorial-rest-api.md): a real app, from a template to its address.
- [Functions](functions.md): libraries, environment variables, secrets, schedules, versions.
- [The ff command](cli.md): everything `ff` does.
