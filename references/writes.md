# Write approval — details

Read this when a write is actually requested: you need the exact card text, the token flow, the approver key,
the blast-radius (dry-run) trick, or you are debugging an approval that was refused.

`SKILL.md` → "Read-only by default; writes need a token from the user" carries the mandatory flow and the agent
rules; this file is the long form.

## What read-only mode blocks

`insert/update/delete/merge/truncate/drop/alter/create/grant/revoke/call`, `select ... into outfile`,
`for update`, `nextval()/setval()`, server-side file reads, `pragma` assignment, multiple statements, and
non-read-only `explain`. Redis is command-allow-listed, MongoDB blocks `$out/$merge`, Elasticsearch only allows
GET/HEAD and query-style POST, and Kafka only allows its read ops.

Read-only mode also refuses functions that change server state without being a DML statement: `OPENQUERY`
pass-through (it runs arbitrary SQL on a linked server), advisory and named locks (`pg_advisory_lock`,
`pg_try_advisory_lock`, `pg_advisory_xact_lock`, `pg_advisory_unlock`, `get_lock`, `release_lock`), statistics
resets and log rotation (`pg_stat_reset`, `pg_rotate_logfile`, `pg_logical_emit_message`), and large-object
writes (`lo_put`, `lo_unlink`).

On Redis the allow-list is per subcommand: `SLOWLOG RESET`, `CONFIG RESETSTAT` and `LATENCY RESET` are refused
in read-only mode (only `SLOWLOG GET|LEN`, `CONFIG GET` and `LATENCY HISTORY|LATEST|GRAPH|DOCTOR|HELP` run).

SQL Server has no session-level read-only transaction and DM8 only attempts one — see `references/engines.md`.

Blocked statements exit with code `4` during parsing — that is a guard, not a connection error, and it means
the statement *is* a write. Nothing was executed.

A text guard cannot see inside stored code: `select my_pkg.do_something()` passes the parser. On MySQL,
PostgreSQL, Oracle, SQLite and ClickHouse the server-side read-only session stops the DML; on SQL Server, on
DM8 when `SET TRANSACTION READ ONLY` is unavailable, and inside autonomous transactions it does not. Use a
read-only database account for anything an agent must not be able to change.

## The card (Chinese on purpose — it is what the user reads, and its labels must stay verbatim)

```
数据库写操作授权
Agent 要执行一条会修改数据库的语句，请确认：
动作：UPDATE（write 真实提交）
位置：erp（mysql）· mysql://app@10.0.0.5:3306/erp
影响：没有 WHERE 条件，可能影响整表所有行
指纹：c969938a796806a1（审批终端会显示同一个指纹，请核对）
语句：update orders set status='X'
是否允许执行？            [同意执行] [取消]
```

The statement is shown **in full** (never a truncated preview), and the fingerprint line lets the user compare
the card with what their terminal prints. Blast-radius hints are computed from the statement: no `WHERE`,
`WHERE 1=1`, `INSERT ... SELECT`, and auto-committing DDL inside a dry run.

## The token

`--allow-write` alone never writes. It stores a **request** and prints the card. The request holds the plan (so
the user's terminal can show the statement), the host session and an expiry — no code, no token, nothing an
agent could lift.

The user approves from their own terminal:

```bash
dbcli approve --id c969938a796806a1 --request-dir "<dir printed by the write command>"
```

`approve` refuses to run inside an agent shell (`DSH_SESSION_ID`, `CLAUDECODE`, `CODEX_*`, `WB_SESSION_ID`,
`AGENT_SESSION_ID` …) or without a TTY. In a terminal it shows the full statement, the target, the impact and
the fingerprint, asks for `y`, then for the approver passphrase, and prints a token:

```
dbcli1.<base64url payload>.<base64url Ed25519 signature>
```

The payload is `{v, jti, requestId, fingerprint, mode, session, expiresAt}`. It is signed with the approver
private key, which is stored encrypted (scrypt + AES-256-GCM) and never leaves the user's terminal in clear
text. The agent gets the token only when the user pastes it back, and reruns:

```bash
dbcli query "update orders set status='X' where id=42" --allow-write --approve <token> --agent
```

`dbcli` verifies the signature against the pinned public key, then checks the fingerprint (verb + mode + engine
+ connection + masked target + the **exact statement**), the host session and the expiry. Any change to the plan
invalidates the token. A token is recorded as used after the run; that bookkeeping lives in a file the agent
can edit, so single-use is best effort — a replay can only run the same approved statement again.

**Verify the blast radius without a second dialog.** A `write` token also covers the matching `--dry-run`, and
the trial run does not spend it:

```bash
dbcli query "update orders set status='X' where id=42" --allow-write --dry-run --approve <token> --agent   # affectedRows: 1
dbcli query "update orders set status='X' where id=42" --allow-write --approve <token> --agent             # committed
```

A `dry-run` token never covers the real write.

## The approver key

One-time setup, in the user's own terminal:

```bash
dbcli approve-keygen        # prompts for a passphrase (≥ 8 characters, never stored)
```

| File | Purpose |
| --- | --- |
| `<user state dir>/approver.key` | Ed25519 private key, encrypted with the passphrase. Signs tokens. |
| `<user state dir>/approver.pub` | Public key. The pin every token is verified against. |

`<user state dir>` is `%LOCALAPPDATA%\dbcli` on Windows and `~/.local/state/dbcli` elsewhere. It is fixed on
purpose: no flag and no environment variable can move it, because an agent could set one and point the pin at a
key it generated itself. `dbcli approve --key <file>` can read a private key from anywhere; only the pin is
fixed. `dbcli doctor` prints both paths, the key fingerprint, and a warning when the pin sits inside a directory
the agent can write. Until a public key exists, an agent-run write cannot be authorized at all; the user can
still run the write themselves in a terminal, where it only asks for `y`.

## Host confirmation tools

The dialog is where the user states their intent; the token is the authorization.

| Host | Confirmation tool | Notes |
| --- | --- | --- |
| **DSH** | `ask_user_question` | native: `next.params` passes straight through (`questions[{id,header,question,options,multi_select}]`) |
| **Claude Code** | `AskUserQuestion` | PascalCase tool name; same shape but `multiSelect` is camelCase |
| **Codex CLI** | none (command approval) | show the card verbatim, then ask the user to run `approve` in a terminal |
| **other / unknown host** | text confirmation | relay the card verbatim and wait for a clear yes |

## Where the files live

| File | Written by | Contents |
| --- | --- | --- |
| `<temp>/dbcli-requests/requests.json` (`DBCLI_STATE_DIR`, or `--request-dir` for `approve`) | the agent-side run | pending requests: the plan with the statement (capped at 4000 characters), the session, the expiry. No credentials. |
| `<temp>/dbcli-requests/used-tokens.json` | the agent-side run | token ids already spent (best effort) |
| `<user state dir>/approver.key`, `approver.pub` | the user's terminal | the key pair |

Entries expire (a request in 15 minutes, a token in 10) and are pruned. If the request directory is not
writable the command fails instead of executing (fail closed).

## What this does and does not guarantee

- **Guaranteed:** nothing runs without a token that is valid for that exact statement, connection, mode and
  session; a token can only be minted with the approver private key, which needs the user's passphrase; the
  request file contains nothing an agent can use; `approve` never runs in an agent shell; the pin cannot be
  redirected by a flag or an environment variable.
- **Not guaranteed, same OS user:** an agent that can drive a real console (key injection into a visible
  window) can still answer a terminal prompt, and an agent that can write the pin directory can replace
  `approver.pub` and sign its own tokens. Under a file sandbox such as DSH's workspace-write policy that write
  is denied and becomes an approval prompt for the user; `doctor` warns when the pin is inside an
  agent-writable directory.
- **Outside the gate entirely:** an agent that can run code can always bypass any client-side gate — it can
  write its own database client, or call this module's API (`main({ publicKey })`, `consumeApproval({ publicKey })`)
  with a key it generated. The gate is a contract for the `dbcli` command line, not a sandbox. The only hard
  boundary is the database account: give the agent a read-only login for anything it must not be able to
  change, and keep the approver key off the machine when an external signer can hold it.

## Recovering from a refusal (exit 7)

Wrong, expired, already-used or malformed token, a token from another session, a missing public key, or a
statement/connection that changed after the card was printed → rerun the same command **without** `--approve`
to get a fresh request. Never guess, never reuse, never edit the request file. "Cannot record the approval
hand-off" means the request directory is not writable: allow writes there or point `DBCLI_STATE_DIR` at a
writable one.
