# agent-pg

agent-pg gives an AI agent a PostgreSQL database of its own. It runs one small, tuned PostgreSQL 18 server in Docker or Podman, keeps a database per project folder, and sets each folder up so that a bare `psql` there (such as the one Claude Code runs) reaches its database without flags or a password in the folder. A short skill tells the agent the database is its own, and the agent decides what to store and how.

## Install

You need Node 18+, `psql` (`brew install libpq && brew link --force libpq` on macOS), and Docker or Podman.

```bash
git clone <repository URL> agent-pg && cd agent-pg && npm install -g .
```

## Use

```bash
cd ~/projects/research
agent-pg init
```

The first `init` starts the server. It then creates a database named after the folder, plus a login for it, and writes `.claude/settings.local.json` (pointing `psql` at the login) and the skill to `.claude/skills/agent-pg/`. Open Claude Code in the folder and it has its database.

To let several agents share one database, give their folders the same `--db`:

```bash
agent-pg init ~/agents/planner --db team
agent-pg init ~/agents/worker --db team
```

Every login acts as the database's owner role, so all its agents can change everything in it, while `session_user` and the audit log still show which login acted. A login cannot connect to other databases.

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
