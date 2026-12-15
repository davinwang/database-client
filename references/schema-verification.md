# Schema verification: has a release's schema reached this environment?

Read this when the question is **"does the target environment already have the tables / columns / indexes this
code version needs?"** — release readiness checks, migration drift, "we deployed vX but the feature throws
`Table doesn't exist`", or comparing a code branch against a live database.

## Scope: read-only, no exceptions

This whole workflow is inspection only. Concretely:

- The only statements involved are `SELECT` against `information_schema` (plus optional `SHOW` and bounded
  `SELECT COUNT(*)`). That is exactly what `dbcli` read mode allows.
- **Never run a migration/DDL file to "see what happens".** `CREATE` / `ALTER` / `DROP` / `UPDATE` are writes:
  they are rejected without `--allow-write` **and** a per-statement user approval, and a MySQL-family DDL
  implicitly commits, so a "trial run" cannot be rolled back. Run the script's **assertion `SELECT`s** only —
  the `CREATE`/`ALTER` half is a separate, authorized change-window action (`references/writes.md`).
- If the verdict is "missing", stop and report. Do not "fix it while you are in there".
- A missing object and a blocked network path are different findings — prove which one you have (Step 6).

## Step 1 — get the connection from the application's own config

The target is whatever the deploying app actually points at, not what the ticket says. Sources, best first:

1. the platform's deployed config for that service/environment (values + environment variables), if the
   project has one;
2. `application-<profile>.yml` / `.properties` or `.env` in the repo, including the profile that environment
   runs;
3. the running pod's environment (only when 1 and 2 disagree).

Record **host, port, database, account**. Datasource keys are project-specific (`spring.datasource.*`,
dynamic multi-datasource blocks such as `...datasource.lucyService.*`, `JDBC_URL`, ...). Copy the password into
the process environment only — never into the command line, a scratch file that gets committed, or the chat.

## Step 2 — connect with split fields, not a URL

Accounts like `user@tenant#cluster` and passwords containing `@ # % &` break `scheme://user:pass@host` URLs
(the parser silently targets the wrong host). Use split fields so nothing needs percent-encoding:

```bash
DB_<NAME>_TYPE=mysql          # or oceanbase / postgres / oracle / ...
DB_<NAME>_HOST=10.0.0.10
DB_<NAME>_PORT=3306
DB_<NAME>_USER=<account>
DB_<NAME>_PASSWORD=<password>
DB_<NAME>_DATABASE=<database>
DB_DEFAULT=<name>
node bin/dbcli.mjs ping --db <name>
```

`ping` printing the server version, database and user is the proof of connection. Local reachability is worth
one cheap check (`test-netconnection` / `nc -z`) so a `ETIMEDOUT` is not mistaken for a schema problem.

## Step 3 — derive the requirement list from the code, not from the release note

The delta that must exist in the environment is what the code changed since the last released tag:

```bash
git grep -h "@TableName" <branch> -- src/main/java | sort -u          # ORM-mapped tables
git diff --name-status <last-release>..<branch> -- src/main/resources/mybatis src/main/java/**/entity
git log --oneline <last-release>..<branch>                           # which change-set touches data at all
```

Then classify:

| Kind | How it shows up | Verification |
| --- | --- | --- |
| new table | new entity/mapper/`@TableName` | existence + columns + indexes |
| new column | new entity field, `ALTER TABLE ... ADD COLUMN` | column + type + nullable + default |
| new index | `ADD KEY` / mapper query path | index name **and** column order |
| data-only change | `UPDATE`/`INSERT` seed script (renames, config rows) | query the affected rows and compare values |

Data-only changes are easy to forget: a table can be "ready" while a name/label row the feature reads is still
the old value.

## Step 4 — query `information_schema` with these templates

One statement per question; keep them copy-pasteable and bounded. Replace `'<db>'` with the target schema.

**1) Existence (the cheap first pass):**

```sql
SELECT TABLE_NAME, TABLE_COLLATION
  FROM information_schema.TABLES
 WHERE TRIM(TABLE_SCHEMA) = '<db>'
   AND TABLE_NAME IN ('<t1>', '<t2>')
 ORDER BY TABLE_NAME;
```

**2) Column count per table** — a single number that catches "half a table landed":

```sql
SELECT TABLE_NAME, COUNT(DISTINCT COLUMN_NAME) AS col_cnt
  FROM information_schema.COLUMNS
 WHERE TRIM(TABLE_SCHEMA) = '<db>' AND TABLE_NAME IN ('<t1>', '<t2>')
 GROUP BY TABLE_NAME;
```

**3) Full column definitions** for the tables that changed — compare against the entity/DDL target state:

```sql
SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, IFNULL(COLUMN_DEFAULT, '<NULL>') AS def
  FROM information_schema.COLUMNS
 WHERE TRIM(TABLE_SCHEMA) = '<db>' AND TABLE_NAME IN ('<t1>', '<t2>')
 ORDER BY TABLE_NAME, ORDINAL_POSITION;
```

**4) Indexes with column order** — a right-named index with the wrong column order is unusable, and a missing
secondary index shows up only under load:

```sql
SELECT TABLE_NAME, INDEX_NAME,
       GROUP_CONCAT(TRIM(COLUMN_NAME) ORDER BY SEQ_IN_INDEX) AS cols
  FROM information_schema.STATISTICS
 WHERE TRIM(TABLE_SCHEMA) = '<db>' AND TABLE_NAME IN ('<t1>', '<t2>')
 GROUP BY TABLE_NAME, INDEX_NAME
 ORDER BY TABLE_NAME, INDEX_NAME;
```

**5) Optional: is the write path actually live?** "Table exists" and "the feature writes to it" are different
claims; a row count plus latest timestamp separates them (do not dump rows containing personal data):

```sql
SELECT COUNT(*) AS rows, MAX(create_time) AS latest FROM `<db>`.`<t1>`;
```

`dbcli desc <table>` / `dbcli indexes <table>` / `dbcli ddl <table>` give the same facts for a single table in a
more readable shape — use them when you are checking one object, and the templates above when you are sweeping
many.

### OceanBase notes (MySQL mode)

- `TRIM()` the schema/table names: values can carry trailing spaces.
- `information_schema.TABLES.ENGINE` is always `NULL`; do not assert on it.
- `information_schema.COLUMNS` can return duplicate rows for `COLUMN_NAME IN (...)`, hence
  `COUNT(DISTINCT COLUMN_NAME)`.
- Mixing `CAST(...)` with `GROUP_CONCAT(...)` in one `UNION` hits
  `Illegal mix of collations`; pin one explicitly (`CAST(x AS CHAR) COLLATE utf8mb4_general_ci`).
- DDL written for MySQL 8 can be accepted but not behave identically; treat the stored DDL script's own notes
  as authoritative over generic MySQL advice.

## Step 5 — verdict, item by item

Report a table, not a sentence. "All good" from one existence query is the classic wrong answer — a table can
exist with 3 of 5 indexes and a missing default that only fails on the first `INSERT`.

| Object | Expectation (from code/DDL) | Actual (from `information_schema`) | Verdict |
| --- | --- | --- | --- |
| `m_x` | 23 cols, 4 secondary indexes | 23 cols, 3 indexes | DIFF (`idx_b` missing) |
| `m_y` | exists | absent | MISSING |
| `m_service` rows | name = `new label` | name = `old label` | DIFF (data) |

For every MISSING/DIFF, name the exact script/step that closes it and whether it needs a change window. Do not
close a schema gap by editing rows or creating objects from this session.

## Step 6 — when the database is not reachable from here

`dbcli` is local-only: it cannot tunnel. If the port is closed from your machine, run the **same read-only
`SELECT`s** from somewhere already inside the target network:

- the deployed service's own pod/container (ACP-deployed vs Rancher-deployed services use different clients —
  follow the project's platform tooling), using whatever SQL client the image already ships
  (`mysql`, `obclient`, `psql`, ...); or
- an approved jump host.

Rules that still apply: `SELECT` only, same templates as Step 4, no package installs, no migration file, no
`--allow-write`. If no client exists in the image, report "cannot verify from here" instead of installing one on
a production host.

## Reporting checklist

- [ ] connection came from the environment's own config, and `ping` confirmed host/database
- [ ] requirement list derived from the code delta (tables, columns, indexes **and** data-only changes)
- [ ] every requirement marked OK / MISSING / DIFF with the observed value
- [ ] network-blocked vs object-missing distinguished
- [ ] no credential, DDL or write statement left behind by this session
