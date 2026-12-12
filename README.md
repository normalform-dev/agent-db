# agent-pg

agent-pg gives AI agents PostgreSQL databases of their own. There are two kinds of databases:

- **The user database** is reachable from anywhere with `psql service=user`. It works like user memory: an agent keeps there what is worth having in every project, such as preferences and lessons learned.
- **A project database** is reached with `agent-pg psql` inside the project's folder. Every agent that works on the project shares it, and several projects can share one.

agent-pg works with any agent that can run a shell command. It writes connection details into the standard PostgreSQL client files, `~/.pg_service.conf` and `~/.pgpass`, so `psql` and every other Postgres client can find them. It writes nothing into project folders or agent settings, and the agent decides what to store and how to organize it.

```mermaid
flowchart LR
  subgraph agents[Any agent that runs shell commands]
    A1[Agent in ~/projects/api]
    A2[Agent in ~/projects/web]
    A3[Agent in any folder]
  end
  subgraph server[PostgreSQL 18 container, 127.0.0.1:54340]
    U[(user_alice<br/>user database)]
    P[(api<br/>project database)]
  end
  A1 -- agent-pg psql --> P
  A2 -- agent-pg psql --> P
  A1 -. psql service=user .-> U
  A2 -. psql service=user .-> U
  A3 -- psql service=user --> U
```

## Install

You need Node 18 or later, `psql`, and Docker or Podman. On macOS, `brew install libpq && brew link --force libpq` installs `psql`.

```bash
git clone https://github.com/normalform-dev/agent-pg.git
cd agent-pg
npm install -g .
```

agent-pg has no npm dependencies, so `npm install -g .` only links the `agent-pg` command to your clone.

Your agent also needs to know that it has these databases. The repository includes a skill, `skills/agent-pg/SKILL.md`, that tells it so. The [skills CLI](https://github.com/vercel-labs/skills) installs it into Claude Code, Codex, Cursor and many other agents. With `-g`, the skill is installed for your user account, so every project gets it:

```bash
npx skills add normalform-dev/agent-pg --skill agent-pg -g
```

For an agent that does not read skills, `agent-pg skill` prints the same instructions, which you can add to a file the agent does read, such as `AGENTS.md`:

```bash
agent-pg skill >> AGENTS.md
```

## Examples

The output below comes from a real run. It has been trimmed, and paths are shortened to `~`.

### Set up the user database

The first `init` starts the server. `init --user` then creates your login and your user database, and it connects once to show that everything works:

```console
$ agent-pg init --user
agent-pg: user database user_alice is ready: psql service=user reaches it from any folder
  database  | login |     acts_as
------------+-------+------------------
 user_alice | alice | user_alice_owner
```

After that, an agent in any folder can create tables in the user database and read them back in a later session:

```console
$ psql service=user -c "create table learnings (id serial primary key, topic text, note text, created timestamptz default now())"
CREATE TABLE

$ psql service=user -c "select topic, note from learnings"
 topic |             note
-------+-------------------------------
 style | prefers short commit messages
 tools | uses podman, not docker
```

### Give a project its own database

`init` names a project's database after its folder unless you name one with `--db`:

```console
$ agent-pg init ~/projects/api
agent-pg: ~/projects/api now uses database api: agent-pg psql in the folder, or psql service=api anywhere
```

`agent-pg psql` finds the project from the current folder or from any folder below it, and it passes its arguments on to `psql`. Outside a project, it connects to the user database:

```console
$ cd ~/projects/api/src
$ agent-pg psql -c "select id, title, claimed_by from tasks order by id"
 id |        title        | claimed_by
----+---------------------+------------
  1 | design the schema   | worker-1
  2 | write the migration | worker-2
  3 | review the API      |
```

### Share a database between projects and agents

A second project uses the same database when you give it the same `--db`:

```console
$ agent-pg init ~/projects/web --db api
agent-pg: ~/projects/web now uses database api: agent-pg psql in the folder, or psql service=api anywhere
```

Agents coordinate through tables rather than through messages. In this example, two workers each claim the next open task. `for update skip locked` makes PostgreSQL skip a row that another worker is claiming at the same moment, so the two workers never get the same task:

```console
$ cd ~/projects/web
$ PGAPPNAME=worker-1 agent-pg psql -c "update tasks set claimed_by = current_setting('application_name')
    where id = (select id from tasks where claimed_by is null order by id limit 1 for update skip locked)
    returning id, title, claimed_by"
 id |       title       | claimed_by
----+-------------------+------------
  1 | design the schema | worker-1

$ PGAPPNAME=worker-2 agent-pg psql -c "...the same statement..."
 id |        title        | claimed_by
----+---------------------+------------
  2 | write the migration | worker-2
```

Every agent connects with your one login, so agents that work side by side should each set `PGAPPNAME` to their own name. The audit log and `pg_stat_activity` then show which agent did what.

### See what is on the server

```console
$ agent-pg list
  database  |  size
------------+---------
 api        | 8014 kB
 user_alice | 8022 kB

User database: user_alice (psql service=user)
Projects:
  ~/projects/api -> api
  ~/projects/web -> api
```

`agent-pg status` shows the container and who is connected, and `agent-pg config` shows where agent-pg keeps each of its files.

### Save and restore a database

A snapshot is a file that holds one whole database. Restoring it drops the database and creates it again from the file, so anything made after the snapshot is gone:

```console
$ agent-pg snapshot api
~/.config/agent-pg/snapshots/api-20261212-111355.dump

$ agent-pg restore api ~/.config/agent-pg/snapshots/api-20261212-111355.dump
Replace database api with ~/.config/agent-pg/snapshots/api-20261212-111355.dump? Type yes: yes
agent-pg: restored api from ~/.config/agent-pg/snapshots/api-20261212-111355.dump
```

### Read the audit log

The server logs every statement that changes a table or its data. `agent-pg logs` follows the log, which has one JSON line per statement. This line, trimmed to its main fields, shows the claim that `worker-1` made:

```json
{"timestamp": "2026-12-12 17:13:55.675 UTC", "user": "alice", "dbname": "api", "application_name": "worker-1",
 "message": "statement: update tasks set claimed_by = current_setting('application_name') where id = (...) returning id, title, claimed_by"}
```

## Commands

| Command | What it does |
|---|---|
| `init --user` | Sets up your user database |
| `init [folder] [--db NAME]` | Gives a project folder a database, or points it at an existing one |
| `psql [args]` | Runs `psql` on the current project's database, or on the user database outside a project |
| `list` | Lists the databases, their sizes, and the projects that use them |
| `create <db>` / `drop <db>` | Creates or drops a database; `drop` asks first |
| `snapshot <db>` / `restore <db> <file>` | Saves a database to a file, or replaces it from one |
| `admin [db]` | Runs `psql` as the server's administrator |
| `up` / `down` / `destroy` | Starts the server, stops it, or deletes it with every database |
| `status` / `logs` | Shows who is connected, or follows the audit log |
| `skill` / `config` | Prints the agent instructions, or shows where agent-pg keeps its files |

## How it works

You have one login on the server, named after your OS user. Each database is owned by its own role, such as `api_owner`, and your login switches to that role whenever it connects to that database. As a result, agents can create, change and drop anything in their databases, and everything they create belongs to the database rather than to a person. The login is not a superuser, so it cannot read the server's files or change its settings.

```mermaid
flowchart TB
  L[login: alice]
  L -- acts as --> UO[user_alice_owner] -- owns --> UD[(user_alice)]
  L -- acts as --> AO[api_owner] -- owns --> AD[(api)]
  ADM[postgres administrator] -. creates .-> UO
  ADM -. creates .-> AO
```

agent-pg keeps its settings in three places:

| File | What agent-pg keeps there |
|---|---|
| `~/.pg_service.conf` | One service per database, plus `user`, inside a marked block |
| `~/.pgpass` | Your login's password, inside a marked block |
| `~/.config/agent-pg/` | The admin password, the list of projects, the generated `compose.yaml`, and snapshots |

agent-pg leaves the rest of `~/.pg_service.conf` and `~/.pgpass` alone, and it saves a copy of each file the first time it changes it. The block in the service file looks like this:

```ini
# >>> agent-pg: managed by agent-pg, edits are replaced >>>
[user]
host=127.0.0.1
port=54340
dbname=user_alice
user=alice

[api]
host=127.0.0.1
port=54340
dbname=api
user=alice
# <<< agent-pg <<<
```

agent-pg does not set a default database for every program. If it did, libpq would fill in the port and the login for your other `psql` connections too. That is why the user database is reached with `service=user` and a project database with `agent-pg psql`.

The databases are separated for organization, not for security. Each database's query statistics stay with that database, but your one login can reach every database you have set up. An agent that names another project's service can therefore use that project's database.

## The server

The server listens on 127.0.0.1:54340 and is tuned for many short sessions within about 1 GB of memory. Commits are asynchronous, so a crash can lose the last fraction of a second of commits, but it never corrupts data. `pg_stat_statements` records every query that each database has run, and statements are cancelled after 2 minutes. Each setting has a comment in `agent-pg.mjs` that explains it.

For pgvector, choose the pgvector image on the first `up`, before any `init`. The image cannot be changed later, because the two images sort text differently, which would break text indexes:

```bash
agent-pg up --image docker.io/pgvector/pgvector:pg18
```

## Hosting on a managed service

agent-pg can keep its databases on a hosted PostgreSQL service, such as Neon, Supabase or Amazon RDS, instead of in a local container. This lets agents on different machines share the same databases. Everything else works the same way: `init` creates the databases and your login on the hosted server, and agents still connect with `psql service=user` and `agent-pg psql`.

1. **Create the server and find its admin connection string.** The admin role needs `CREATEROLE` and `CREATEDB`, but it does not need to be a superuser. The default role that these services give you usually has both.

2. **Point agent-pg at the server.** Pass the admin connection string to the first `up`. agent-pg checks that it can connect, and it saves the connection string in `~/.config/agent-pg/config`, which only you can read:

   ```bash
   agent-pg up --url 'postgresql://admin:secret@db.example.com:5432/postgres?sslmode=require'
   ```

   agent-pg connects with the URL's `sslmode`, or with `require` when the URL does not name one.

3. **Set up the user database and your projects as usual:**

   ```bash
   agent-pg init --user
   agent-pg init ~/projects/api
   ```

The `--url` option only applies to the first `up`. If you have already used agent-pg with the local container, either delete that setup with `agent-pg destroy` first, or keep both setups side by side by giving the hosted one its own settings folder:

```bash
export AGENT_PG_HOME=~/.config/agent-pg-hosted
agent-pg up --url 'postgresql://admin:secret@db.example.com:5432/postgres'
```

Some things work differently on a hosted server:

- **The provider runs the server.** `down`, `destroy` and `logs` refer to the local container, so agent-pg refuses them. The provider's console has the server's logs and settings.
- **Use the provider's backups.** `snapshot` and `restore` need a superuser, which hosted services do not give you. Most services offer backups, point-in-time restore or database branches instead.
- **Extensions depend on the provider.** agent-pg tries to install `pg_stat_statements` and `vector` in every database as the admin. If the service refuses, `init` prints a warning and carries on without them.
- **Connections are limited.** Every agent session is one connection, and hosted plans often allow only a few dozen. If many agents work at once, connect through the service's connection pooler.

This mode has been tested against a local server with a non-superuser admin, but not yet against a hosted service.
