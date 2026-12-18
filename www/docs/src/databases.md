# Databases

FF gives your account PostgreSQL databases, **as Amazon RDS** gives instances. Your functions keep their data there, and a database moves to RDS with PostgreSQL's own tools, `pg_dump` and `pg_restore`.

| | FF | Amazon RDS for PostgreSQL |
|---|---|---|
| Engine | PostgreSQL 18 | PostgreSQL 18 and older ones |
| A database | A database and its user, who owns it | An instance, and its databases |
| Connection | TLS only: `postgresql://…?sslmode=require` | TLS if you choose |
| Password | Random, shown once; FF keeps no copy | Yours, or Secrets Manager's |
| Limits on the beta | One database, 1,024 MB, 10 sessions at once | The instance's |
| Billing | Storage per GB-month, at RDS's price, 1 GB-month free each month | Storage, and the instance's hours |

## Make one

```bash
ff db create orders --secret-for orders-api
# orders made: its connection string, shown this once
# postgresql://ff_3f9c…:Xq3v…@<host>:5432/ff_3f9c…?sslmode=require
# DATABASE_URL set on orders-api
```

The connection string, with its password, is shown at that moment only. `--secret-for` also gives it to a function, as the secret `DATABASE_URL`; say it again for each function that needs it. A lost password is replaced, never recovered:

```bash
ff db password orders --secret-for orders-api     # a new one, shown once; the old one stops working
```

The console's Databases page does the same.

## Use it from a function

The function reads `DATABASE_URL` from its environment, as an app written for Lambda and RDS reads its own:

```js
import pg from 'pg';
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

export const handler = async () => {
  const { rows } = await pool.query('select now() as now');
  return rows[0];
};
```

```python
import os, psycopg

def lambda_handler(event, context):
    with psycopg.connect(os.environ["DATABASE_URL"]) as conn:
        return {"now": str(conn.execute("select now()").fetchone()[0])}
```

Make the pool or the connection outside the handler when you can, as on Lambda: an instance that serves many calls then keeps one connection, and your 10 sessions go further.

A function always reaches its account's databases, whatever the account's internet access.

> [!NOTE]
> **On the beta server**, a database answers your functions only: `psql` from your own machine can't reach it. To look at your data, call a function that reads it.

## Its life

- **What it holds:** `ff db get orders`, or its page in the console: its state, its size, its sessions. FF measures it every hour. `ff db list` lists the account's.
- **Past the plan's storage:** the account's owners get an e-mail at 80% and at 100%. Past 100%, new sessions start read-only, and a write is refused (SQLSTATE 25006) until the database is smaller. A session may lift that for itself, `SET default_transaction_read_only = off`, to delete what you no longer need.
- **Alarms:** on its sessions or its storage, hour by hour, as CloudWatch's for RDS.
- **Delete it:** `ff db delete orders`, after asking. Its data goes with it.

## Moving to Amazon RDS

`pg_dump` from FF, then `pg_restore` into an RDS PostgreSQL 18 instance. `ff export` writes the steps with your database's names in them: see [Moving to AWS](moving-to-aws.md).
