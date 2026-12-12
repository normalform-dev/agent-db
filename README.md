# agent-pg

agent-pg gives an AI agent a PostgreSQL database of its own. It runs one small, tuned PostgreSQL 18 server in Docker or Podman, keeps a database per project folder, and sets each folder up so that a bare `psql` there (such as the one Claude Code runs) reaches its database without flags or a password in the folder. A short skill tells the agent the database is its own, and the agent decides what to store and how.

## Install

You need Node 18+, `psql` (`brew install libpq && brew link --force libpq` on macOS), and Docker or Podman.

```bash
git clone <repository URL> agent-pg && cd agent-pg && npm install -g .
```

## Examples

The output below is from real runs, with paths shortened.

### Give a folder a database

The first `init` starts the server. `init` then creates a database named after the folder and a login for it, and shows who the login acts as:

```console
$ cd ~/projects/research
$ agent-pg init
agent-pg: ~/projects/research now uses database research as login research
  login   |    acts_as     | database
----------+----------------+----------
 research | research_owner | research
```

From then on, plain `psql` in that folder reaches the database, which is what Claude Code runs:

```console
$ psql -c "create table notes (id serial primary key, body text, created timestamptz default now())"
CREATE TABLE
```

That works because `init` wrote `.claude/settings.local.json`, which points `psql` at the login without putting a password in the folder. It also wrote the skill to `.claude/skills/agent-pg/SKILL.md`.

```json
{
  "env": {
    "PGSERVICEFILE": "/Users/you/.config/agent-pg/pg_service.conf",
    "PGPASSFILE": "/Users/you/.config/agent-pg/pgpass",
    "PGSERVICE": "research",
    "PGAPPNAME": "research"
  },
  "permissions": { "allow": ["Bash(psql:*)"] }
}
```

### Let two agents share a database

Give both folders the same `--db`. Each folder gets its own login, and both act as the database's owner:

```console
$ agent-pg init ~/projects/planner --db team
agent-pg: ~/projects/planner now uses database team as login planner
$ agent-pg init ~/projects/worker --db team
agent-pg: ~/projects/worker now uses database team as login worker
```

If the planner creates a `tasks` table, the worker can claim a task from it, and `session_user` records which agent did it:

```console
$ cd ~/projects/worker
$ agent-pg psql -c "update tasks set claimed_by = session_user where id = 1 returning *"
 id |     title     | claimed_by
----+---------------+------------
  1 | read the spec | worker
```

### See what is on the server

```console
$ agent-pg list
 database |     logins      |  size
----------+-----------------+---------
 research | research        | 7998 kB
 team     | planner, worker | 8014 kB

Folders:
  ~/projects/planner -> team (login planner)
  ~/projects/research -> research (login research)
  ~/projects/worker -> team (login worker)
```

### Save a database, and see who changed what

```console
$ agent-pg snapshot team
~/.config/agent-pg/snapshots/team-20261212-105001.dump

$ agent-pg restore team ~/.config/agent-pg/snapshots/team-20261212-105001.dump
Replace database team with ~/.config/agent-pg/snapshots/team-20261212-105001.dump? Type yes: yes
agent-pg: restored team from ~/.config/agent-pg/snapshots/team-20261212-105001.dump
```

`agent-pg logs` follows the audit log, which has one JSON line for each statement that changed something. This line is trimmed to its main fields:

```console
$ agent-pg logs 1
{"timestamp":"2026-12-12 16:50:01.644 UTC","user":"worker","dbname":"team","message":"statement: update tasks set claimed_by = session_user where id = 1 returning *","application_name":"worker", ...}
```

## Commands

| Command | What it does |
|---|---|
| `init [folder] [--db NAME] [--login NAME]` | Gives a folder a database and a login |
| `list` | Lists databases, logins, sizes and folders |
| `create <db>` / `drop <db>` | Creates or drops a database (`drop` asks first) |
| `snapshot <db>` / `restore <db> <file>` | Saves a database to a file, or replaces it from one |
| `psql` / `admin [db]` | Runs `psql` as the folder's login, or as the administrator |
| `up` / `down` / `destroy` / `status` / `logs` | Manages the server |
| `skill` / `config` | Prints the skill, or where files are kept |

## Files and credentials

Project folders hold no secrets. Everything lives in `~/.config/agent-pg` (or `AGENT_PG_HOME`): the admin password, a `pg_service.conf` and a `pgpass` file with one entry per login, the generated `compose.yaml`, and snapshots. The `pgpass` file belongs to you, so any agent that reads it could sign on as another login. Logins record who did what, but they are not a security boundary between your agents.

## Server

The server listens on 127.0.0.1:54340 and is tuned for many short sessions in about 1 GB of memory. Commits are asynchronous, so a crash can lose the last fraction of a second of commits but never corrupts data. `pg_stat_statements` records every query each database has run, and a JSON audit log records every statement that changes data, with the login that sent it (`agent-pg logs`). Statements from agent logins time out after 2 minutes.

For pgvector, choose its image on the first `up`, before any `init`. The image cannot be changed later.

```bash
agent-pg up --image docker.io/pgvector/pgvector:pg18
```

To use a server you already have, such as a managed one, pass an admin URL on the first `up`. The admin needs `CREATEROLE` and `CREATEDB` but not superuser. `snapshot`, `restore` and the server commands do not apply there, and this mode has only been tested locally.

```bash
agent-pg up --url 'postgresql://admin:secret@db.example.com:5432/postgres'
```
