# AI coding agents

`ff mcp` serves `ff`'s commands to an AI coding agent as tools, through the Model Context Protocol. The agent can then read your functions, their logs and their errors itself, and, if you allow it, deploy.

## Set it up

Log in first ([Quickstart, step 3](quickstart.md#3-log-in)): the agent acts as you, with your login.

**Claude Code:**

```bash
claude mcp add ff -- ff mcp                  # the tools that read
claude mcp add ff -- ff mcp --allow-write    # and those that change the account
```

**Cursor**, in `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "ff": { "command": "ff", "args": ["mcp"] }
  }
}
```

**VS Code**, in `.vscode/mcp.json`:

```json
{
  "servers": {
    "ff": { "type": "stdio", "command": "ff", "args": ["mcp"] }
  }
}
```

Any other client of the protocol runs the same command, `ff mcp`, and talks to it on its standard input and output.

## What the agent can do

| | Tools |
|---|---|
| Always | Read: the functions, one function, its logs, its calls, its metrics, a trace, the usage, the balance, the cost on AWS, the queues, topics, buckets, databases and caches, and `ff doctor` |
| With `--allow-write` | Deploy a function, call one, set environment variables, publish a version, set an alias, send a message to a queue, publish one to a topic, send a dead-letter queue's messages back, deploy a site |
| Never | Delete anything, make a key, set a secret, log in |

The last row stays a person's work, whatever the agent is asked.

## A good first use

Without `--allow-write`, the agent is a reader that knows your account. Ask it why a function fails: it reads the function's recent calls, finds the failed one, reads that call's log lines and its trace, and answers from what happened, not from a guess.
