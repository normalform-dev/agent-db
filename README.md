# agent-pg

agent-pg gives an AI agent a PostgreSQL database of its own. It is a small Node command-line tool with no npm dependencies, so it runs the same way on macOS, Linux and Windows. It runs one small, tuned PostgreSQL 18 server per user in Docker or Podman, keeps one database per project on it, and connects a project folder to its database. After `agent-pg init` in a folder, a bare `psql` there, such as the one Claude Code runs, reaches that folder's database with no flags, and the folder holds no password. A short skill, which `init` writes into the folder, tells the agent that the database is its own. What to store and how to lay it out are left to the agent, which already knows SQL and `psql` well.

The idea follows Anthropic's [Unhobbling agent harnesses](https://claude.dev/blog/unhobbling-agent-harnesses): give Claude a general tool with a simple interface, such as SQL, and stay out of its way. In Anthropic's formalization of Fermat's Last Theorem, a team of 1,000 agents shared one Postgres database that nobody had told them how to use, and designed their own tables for assignments, notes and finished work.

## Install

agent-pg needs Node 18 or later and `psql` (with `pg_dump` and `pg_restore`, which come with it), plus Docker or Podman for the local server. On macOS, `brew install libpq && brew link --force libpq` installs `psql`. On Windows, the PostgreSQL installer from postgresql.org includes it; add its `bin` folder to `PATH`.

Clone the repository and install the command from it. `npm install -g .` links the clone into npm's global folder, so later changes to the clone take effect at once:

```bash
git clone <repository URL> agent-pg
cd agent-pg
npm install -g .
```

Without installing, `node agent-pg.mjs <command>` in the clone runs the same tool. agent-pg has been tested on macOS with Podman; it is written to work on Linux and Windows, but has not been run there yet.

## Give a folder a database

```bash
cd ~/projects/research
agent-pg init
```

The first `init` on a machine starts the server, which takes a few seconds. `init` then creates a database named after the folder (`research`) and a login for the folder, and writes two things into it:

- `.claude/settings.local.json`, which points `psql` at the login through the variables `PGSERVICEFILE`, `PGPASSFILE`, `PGSERVICE` and `PGAPPNAME`, and allows `psql` to run without a permission prompt. Claude Code does not commit this file.
- `.claude/skills/agent-pg/SKILL.md`, the skill. It tells the agent that the database is its own and points it at the `agent-pg` commands, so the agent can check the server, list databases, take snapshots and set up other folders. It asks the agent to check with you before `restore`, `drop` or `destroy`. Claude Code still asks your permission before each `agent-pg` command, because `init` allows only `psql` without a prompt. A folder gets a newer skill when you run `init` there again.

Open Claude Code in the folder and it has its database. To try the connection yourself, run `agent-pg psql` in the folder.

`init` takes `--db NAME` to use a database with another name, and `--login NAME` for the login. To give the skill to an agent that is not Claude Code, print it with `agent-pg skill`, and set the same four variables in that agent's environment.

## Where credentials live

Nothing secret goes into a project folder. agent-pg keeps its files in `~/.config/agent-pg` (`$XDG_CONFIG_HOME/agent-pg` when that is set, and `%APPDATA%\agent-pg` on Windows), or in the folder that `AGENT_PG_HOME` names. On macOS and Linux only you can read the files that hold passwords:

| File | What it holds |
|---|---|
| `config` | The server's port and image, and the administrator's password or URL |
| `pg_service.conf` | One libpq service per login, named after the login: host, port, database and user |
| `pgpass` | Each login's password, in libpq's password-file format |
| `links` | Which folder uses which login and database, for `agent-pg list` |
| `compose.yaml` | The server's container definition, written by `up` |
| `snapshots/` | Saved databases |

A folder's `.claude/settings.local.json` names these files by their full paths, so `psql` finds them from any folder the agent works in. `agent-pg config` prints where they are.

## Several agents and several projects

Each `init` makes one login. Several folders can share one database by naming it, so their agents work in the same tables:

```bash
agent-pg init ~/agents/planner --db team
agent-pg init ~/agents/worker-1 --db team
agent-pg init ~/agents/worker-2 --db team
```

Each database has an owner role, such as `team_owner`, that owns everything in it. Each login switches to that role when it signs on to the database, so every agent can read and change every object, while `session_user`, `pg_stat_activity` and the audit log still name the login that did it. PostgreSQL's transactions and row locks handle concurrent writes, and patterns such as `SELECT ... FOR UPDATE SKIP LOCKED` let agents claim work from a shared table.

Databases are separate from one another: a login can connect only to its own database, and `pg_stat_statements` shows each database's agents only the statements of their own database. All passwords sit in one `pgpass` file that belongs to you, though, so an agent that reads that file could sign on as another login. The logins record who did what; they do not keep agents on the same machine from posing as each other.

## What an agent can do

An agent's login acts as its database's owner, so it can create, change and drop any table, view, function, schema, index or trigger, and install trusted extensions such as `pg_trgm`, `ltree`, `hstore` and `pgcrypto`. It is not a superuser: it cannot read the server's files, or reach another database. Two limits apply to its sessions, and the agent can see them with `\drds`: a statement is cancelled after 2 minutes, and a session that sits idle inside an open transaction is ended after 5, so a stalled agent cannot hold locks that other agents wait on.

The administrator installs `pg_stat_statements` in each database. It lists every distinct statement that the database's sessions have run, with its call count and timings, which is the database's own record of the queries that worked.

## Commands

| Command | What it does |
|---|---|
| `agent-pg init [folder] [--db NAME] [--login NAME]` | Sets up a folder, as described above |
| `agent-pg list` | Lists the databases, their logins and sizes, and the folders set up |
| `agent-pg create <db>` | Creates a database without setting up a folder |
| `agent-pg drop <db>` | Drops a database, with the logins that no other database uses, after you type `yes` |
| `agent-pg snapshot <db>` | Saves a database to `snapshots/` |
| `agent-pg restore <db> <file>` | Drops a database and creates it again from a snapshot, after you type `yes` |
| `agent-pg psql [args]` | Runs `psql` as the current folder's login |
| `agent-pg admin [db] [args]` | Runs `psql` as the administrator |
| `agent-pg up [--port N] [--image IMAGE] [--url URL]` | Starts the server. `init` runs it the first time, so you need it only to choose options, which apply to the first `up` only |
| `agent-pg down` | Stops the server and keeps the data |
| `agent-pg destroy` | Deletes the server, every database and the connection files, after you type `yes` |
| `agent-pg status` | Shows the container and who is connected |
| `agent-pg logs [lines]` | Follows the audit log |
| `agent-pg skill` | Prints the skill |
| `agent-pg config` | Shows where agent-pg keeps its files |

## Performance

The container definition is written out in `agent-pg.mjs`, with a comment beside each setting. The image is `postgres:18-alpine`, and the server is tuned for many short statements from many sessions within about 1 GB of memory: 256 MB of shared buffers, 8 MB of memory per sort, JIT compilation off because it slows short queries, and cost settings for SSD storage. Commits are asynchronous (`synchronous_commit=off`), so a crash can lose the last fraction of a second of commits, though it never corrupts the database.

On a MacBook with Podman, the first `init` starts the server and sets up the folder in about 3 seconds, and the idle container uses a few megabytes of memory. A 10-second `pgbench` run inside the container, with 50 concurrent clients and these settings, measured about 22,000 read-write and 178,000 read-only transactions per second. The server allows 200 connections, one per agent session; past a few hundred concurrent agents, put a connection pooler such as PgBouncer in front of it, or use a managed service that includes one.

## The audit log

The server writes every DDL statement and every statement that changes data, with the login and application name of the session that sent it, to a JSON log in the data volume. Reads are left out because they are most of the traffic. Statements that run longer than a second are logged too. `agent-pg logs` follows the newest file. agent-pg sends each password to the server as a SCRAM verifier, which PostgreSQL stores as it is, so no password reaches the log or `pg_stat_statements`.

## pgvector

The default image has no pgvector. To use the pgvector image, choose it on the first `up`, before any `init`:

```bash
agent-pg up --image docker.io/pgvector/pgvector:pg18
```

The image is fixed for the life of the data, because the Alpine and Debian images sort text differently and switching between them breaks text indexes. agent-pg has no command to move existing databases to another image: a snapshot holds one database but not the logins and owner roles that `destroy` deletes, so switching means starting again. pgvector is not a trusted extension, so an agent cannot install it, and agent-pg installs it as the administrator in every database whenever the image has it.

## A managed or existing PostgreSQL server

agent-pg can use a server you already run, such as Neon, Supabase or Amazon RDS, instead of a container. Give the first `up` the URL of a role that can create roles and databases:

```bash
agent-pg up --url 'postgresql://admin:secret@db.example.com:5432/postgres'
```

`init`, `create`, `drop`, `list` and `psql` then work against that server. The connection uses the URL's `sslmode`, or `require` when the URL names none. The server's settings, logs and backups are the provider's, so `down`, `destroy`, `logs`, `snapshot` and `restore` do not apply; use the provider's backups or branches instead.

The administrator does not have to be a superuser, which most managed services do not offer: a role with `CREATEROLE` and `CREATEDB` is enough. That is how this mode was tested, against the local container. Such a role cannot install `pg_stat_statements`, so agent-pg prints a warning and goes on; the agents then have it only where the provider installs it. The mode has not been tried against a hosted service yet.
