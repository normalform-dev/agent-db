# agent-pg

agent-pg gives AI agents PostgreSQL databases of their own. It runs one small, tuned PostgreSQL 18 server in Docker or Podman and gives you two kinds of database on it:

- **A user database**, reachable from anywhere with `psql service=user`. It works like user memory: an agent keeps what is worth having in every project.
- **A database per project**, reached with `agent-pg psql` inside the project folder. Every agent working on the project shares it, and several projects can share one.

agent-pg works with any agent that can run a shell command. It writes connection details into libpq's standard files (`~/.pg_service.conf` and `~/.pgpass`), so `psql` and any other Postgres client find them, and it writes nothing into project folders or agent settings.

## Install

You need Node 18+, `psql` (`brew install libpq && brew link --force libpq` on macOS), and Docker or Podman.

```bash
git clone <repository URL> agent-pg && cd agent-pg && npm install -g .
```

Then tell your agent about its databases. `agent-pg skill` prints a short set of instructions. You can install it as a skill, for example for Claude Code, or paste it into `AGENTS.md`:

```bash
mkdir -p ~/.claude/skills/agent-pg && agent-pg skill > ~/.claude/skills/agent-pg/SKILL.md
```

## Examples

Output is from test runs, trimmed and with paths shortened.

### Set up the user database

The first `init` starts the server. It also creates your login and the user database:

```console
$ agent-pg init --user
agent-pg: user database user_adamshedivy is ready: psql service=user reaches it from any folder
     database     |    login    |        acts_as
------------------+-------------+------------------------
 user_adamshedivy | adamshedivy | user_adamshedivy_owner
```

From then on, any agent in any folder can reach it:

```console
$ psql service=user -c "create table prefs (key text primary key, value text)"
CREATE TABLE
```

### Give a project a database

`init` names the database after the folder, unless `--db` names one:

```console
$ agent-pg init ~/projects/api
agent-pg: ~/projects/api now uses database api: agent-pg psql in the folder, or psql service=api anywhere
```

`agent-pg psql` finds the project from the current folder or any folder below it, and passes its arguments to `psql`. Outside a project, it connects to the user database:

```console
$ cd ~/projects/api/src
$ agent-pg psql -c "select current_database()"
 current_database
------------------
 api
```

### Share a database between projects and agents

Point a second project at the same database with `--db`:

```console
$ agent-pg init ~/projects/web --db api
agent-pg: ~/projects/web now uses database api: agent-pg psql in the folder, or psql service=api anywhere
```

Every agent connects with your one login, so agents working side by side should set `PGAPPNAME` to their own names. The audit log and `pg_stat_activity` then show which agent did what:

```console
$ cd ~/projects/web
$ PGAPPNAME=reviewer agent-pg psql -c "select count(*) from tasks"
```

### See what is on the server

```console
$ agent-pg list
     database     |  size
------------------+---------
 api              | 7934 kB
 user_adamshedivy | 7966 kB

User database: user_adamshedivy (psql service=user)
Projects:
  ~/projects/api -> api
  ~/projects/web -> api
```

`agent-pg snapshot <db>` saves a database to a file, and `agent-pg restore <db> <file>` brings it back. `agent-pg logs` follows the audit log, which has one JSON line, naming the login and the application, for each statement that changed something.

## Commands

| Command | What it does |
|---|---|
| `init --user` | Sets up your user database |
| `init [folder] [--db NAME]` | Gives a project folder a database, or points it at an existing one |
| `psql [args]` | Runs `psql` on the current project's database, or the user database |
| `list` | Lists databases, sizes and projects |
| `create <db>` / `drop <db>` | Creates or drops a database (`drop` asks first) |
| `snapshot <db>` / `restore <db> <file>` | Saves a database to a file, or replaces it from one |
| `admin [db]` | Runs `psql` as the administrator |
| `up` / `down` / `destroy` / `status` / `logs` | Manages the server |
| `skill` / `config` | Prints the agent instructions, or where settings are kept |

## How it works

You have one login on the server, named after your OS user. Each database has an owner role, and your login acts as that role in each database, so agents can create, change and drop anything there. The login is not a superuser and cannot read the server's files.

agent-pg adds a marked block to `~/.pg_service.conf` (one service per database, plus `user`) and to `~/.pgpass` (your login's password). It leaves the rest of those files alone and saves a copy of each the first time it changes it. Its own settings, such as the admin password, the project list and snapshots, live in `~/.config/agent-pg`.

Separation between databases is for organization, not security. Query statistics stay per database, but your login can reach every database you have set up, so an agent that names another project's service can use that database.

## Server

The server listens on 127.0.0.1:54340 and is tuned for many short sessions in about 1 GB of memory. Commits are asynchronous, so a crash can lose the last fraction of a second of commits but never corrupts data. `pg_stat_statements` records every query each database has run, and statements time out after 2 minutes.

For pgvector, choose its image on the first `up`, before any `init`. The image cannot be changed later.

```bash
agent-pg up --image docker.io/pgvector/pgvector:pg18
```

To use a server you already have, such as a managed one, pass an admin URL on the first `up`. The admin needs `CREATEROLE` and `CREATEDB` but not superuser. `snapshot`, `restore` and the server commands do not apply there, and this mode has only been tested locally.

```bash
agent-pg up --url 'postgresql://admin:secret@db.example.com:5432/postgres'
```
