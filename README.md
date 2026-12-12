# agent-pg

agent-pg gives an AI agent a PostgreSQL database of its own. One command starts a small, tuned PostgreSQL 18 server in Docker or Podman, creates a role and a database that the agent owns, and sets up `psql` in this folder so that it connects with no flags or password. A short skill tells the agent that the database is its own. Everything else, such as what to store and how to lay it out, is left to the agent, which already knows SQL and `psql` well.

The idea follows Anthropic's [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses): give Claude a general tool with a simple interface, such as SQL, and stay out of its way. In Anthropic's formalization of Fermat's Last Theorem, a team of 1,000 agents shared one Postgres database that nobody had told them how to use, and designed their own tables for assignments, notes and finished work.

## Quick start

You need Docker or Podman, `psql`, and `python3`. On macOS, `brew install libpq && brew link --force libpq` installs `psql`.

```bash
./agent-pg up
```

The command starts the container, creates the role and database `agent`, and prints who `psql` connects as. It takes a few seconds, and running it again changes nothing that already exists. Then open Claude Code in this folder:

```bash
claude
```

Claude Code reads `.claude/settings.local.json`, which `up` wrote. It sets `PGSERVICE` and the files it names, so every `psql` that Claude runs reaches the agent's database, and it allows `psql` without a permission prompt. The skill in `skill/SKILL.md` is linked into `.claude/skills/agent-pg`.

To use the skill with another agent or in another folder, copy `skill/` into that agent's skills folder and set the same four variables there: `PGSERVICEFILE`, `PGPASSFILE`, `PGSERVICE` and `PGAPPNAME`.

## What the agent can do

The `agent` role owns the database and its `public` schema. It can therefore create, change and drop any table, view, function, schema, index or trigger, and install trusted extensions such as `pg_trgm`, `ltree`, `hstore` and `pgcrypto`. It is not a superuser, so it cannot read the server's files or drop the server's other databases. Two limits apply to its sessions, and the agent can see them with `\drds`: a statement is cancelled after 2 minutes, and a session that sits idle inside an open transaction is ended after 5, so a stalled agent cannot hold locks that other agents wait on.

The administrator installs `pg_stat_statements`, which lists every distinct statement the server has run with its call count and timings. The agent can read it for every session, which is the database's own record of the queries that worked.

## Commands

| Command | What it does |
|---|---|
| `./agent-pg up` | Starts PostgreSQL, creates the role and database, and writes the connection files |
| `./agent-pg down` | Stops the container and keeps the data |
| `./agent-pg destroy` | Deletes the container and its data, after you type `yes` |
| `./agent-pg psql [args]` | Runs `psql` as the agent |
| `./agent-pg admin [args]` | Runs `psql` as the administrator |
| `./agent-pg add-agent <name>` | Gives one more agent its own login to the same database |
| `./agent-pg snapshot` | Saves the database to `snapshots/` with `pg_dump` |
| `./agent-pg restore <file>` | Replaces the database with a snapshot, after you type `yes` |
| `./agent-pg logs [lines]` | Follows the audit log |
| `./agent-pg status` | Shows the container and who is connected |

## Several agents on one database

`./agent-pg add-agent researcher_2` creates a login called `researcher_2`, adds a section for it to `.pg_service.conf`, and prints the variables to set in that agent's environment. The login switches to the `agent` role when it signs on, so every agent can read and change every object, and the objects any agent creates belong to `agent`. Each agent keeps its own identity, though: `session_user`, `pg_stat_activity` and the audit log all name the login, and `PGAPPNAME` names the session. PostgreSQL's transactions and row locks handle the concurrent writes, and patterns such as `SELECT ... FOR UPDATE SKIP LOCKED` let agents claim work from a shared table.

Each agent session is one connection, and the server allows 200. Past a few hundred concurrent agents, put a connection pooler such as PgBouncer in front of the server, or use a managed service that includes one.

## Performance

`compose.yaml` holds every setting with a comment saying why. The image is `postgres:18-alpine`, and the server is tuned for many short statements from many sessions within about 1 GB of memory: 256 MB of shared buffers, 8 MB of memory per sort, JIT compilation off because it slows short queries, and cost settings for SSD storage. Commits are asynchronous (`synchronous_commit=off`), so a crash can lose the last fraction of a second of commits, though it never corrupts the database. Set `synchronous_commit=on` if every commit must survive a crash.

On a MacBook with Podman, `up` starts a new database in under 3 seconds, and the idle container uses a few megabytes of memory. A 10-second `pgbench` run with 50 concurrent clients measured about 22,000 read-write transactions per second and 178,000 read-only transactions per second.

## The audit log

The server writes every DDL statement and every statement that changes data, with the login and application name of the session that sent it, to a JSON log in the data volume (`log_statement=mod`). Reads are left out because they are most of the traffic; set `log_statement=all` in `compose.yaml` to log them too. Statements that run longer than a second are logged as well. `./agent-pg logs` follows the newest file. The setup scripts turn logging off for their own sessions, so passwords never reach the log.

## pgvector

The default image has no pgvector. To add it, set `AGENT_PG_IMAGE=docker.io/pgvector/pgvector:pg18` in `.env` and run `./agent-pg up` again. pgvector is not a trusted extension, so the agent cannot install it, and `up` installs it as the administrator whenever the image has it.

## A managed or existing PostgreSQL server

The same setup works against a server you already run, such as Neon, Supabase or Amazon RDS. Set `AGENT_PG_ADMIN_URL` to the URL of a role that can create roles and databases, and `up` skips the container:

```bash
AGENT_PG_ADMIN_URL='postgresql://admin:secret@db.example.com:5432/postgres' ./agent-pg up
```

`up` then creates the role and database on that server, connects with `sslmode=require`, and writes the same connection files. The server's settings, logs and backups are then the provider's, so `logs`, `down` and `destroy` do not apply. This mode has not yet been tried against a managed provider. Some providers restrict `CREATE DATABASE`, `GRANT pg_read_all_stats` or `pg_stat_statements`, and `up` stops at the first statement the server refuses.

## Files

| Path | What it holds |
|---|---|
| `agent-pg` | The command |
| `compose.yaml` | The container and the server's settings |
| `sql/bootstrap.sql` | Creates the role and database; run by `up` |
| `sql/add-agent.sql` | Creates one more agent's login; run by `add-agent` |
| `skill/SKILL.md` | The skill that tells the agent the database is its own |
| `.env`, `.pgpass`, `.pg_service.conf`, `.claude/settings.local.json` | Written by `up`, and kept out of git |
