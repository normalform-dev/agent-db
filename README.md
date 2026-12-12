# agent-db

agent-db gives AI agents databases a database of their own (PostgreSQL or SQLite). There are two types of databases:

- **The user database** is reachable from every project. It works like user memory: an agent keeps there what is worth having anywhere, such as preferences and lessons learned.
- **A project database** belongs to one project folder. Every agent that works on the project shares it, and several projects can share one.

Agents open either kind with one command, `agent-db sql`. It starts the database's own client, `psql` or `sqlite3`, and passes every argument through to it, so agents use the SQL and client commands they already know. agent-db works with any agent that can run a shell command, it writes nothing into project folders or agent settings, and the agent decides what to store and how to organize it.

```mermaid
flowchart LR
  subgraph agents[Any agent that runs shell commands]
    A1[Agent in ~/projects/api]
    A2[Agent in ~/projects/web]
    A3[Agent in any folder]
  end
  SQL{{agent-db sql}}
  subgraph pg[PostgreSQL 18 container]
    P[(api<br/>project database)]
  end
  subgraph files[~/.local/share/agent-db]
    U[(user_alice.db<br/>user database)]
  end
  A1 --> SQL
  A2 --> SQL
  A3 --> SQL
  SQL -- psql --> P
  SQL -- sqlite3 --> U
```

## Choosing an engine

Each database picks its engine when it is created, and you can mix them: the user database can be SQLite while a project uses PostgreSQL. New databases use PostgreSQL unless you pass `--engine sqlite` or set `AGENT_DB_ENGINE=sqlite`.

| | PostgreSQL | SQLite |
|---|---|---|
| Runs as | One small server in Docker or Podman, started when first needed | One file per database, with no server |
| Good for | Many agents writing at once, extensions, an audit log of every change | A single agent or light sharing, and machines without Docker |
| Concurrent writes | Many at once, with row locks | One at a time; `agent-db sql` waits up to five seconds for a lock |
| Who did what | Each session's `PGAPPNAME` appears in the log and `pg_stat_activity` | Recorded only in your own columns |
| Snapshots | `pg_dump` files | Consistent copies made with `.backup` |

## Install

You need Node 18 or later. PostgreSQL databases also need `psql` (`brew install libpq && brew link --force libpq` on macOS) and Docker or Podman. SQLite databases need `sqlite3`, which macOS includes.

```bash
git clone https://github.com/normalform-dev/agent-db.git
cd agent-db
npm install -g .
```

Your agent also needs to know that it has these databases. The repository includes a skill, `skills/agent-db/SKILL.md`, that tells it so.

```bash
npx skills add normalform-dev/agent-db --skill agent-db -g
```

For an agent that does not read skills, `agent-db skill` prints the same instructions, which you can add to a file the agent does read, such as `AGENTS.md`:

```bash
agent-db skill >> AGENTS.md
```

## Examples

The output below comes from real runs. It has been trimmed, and paths are shortened to `~`.

### Set up the user database

`init --user` creates the user database and connects once to show that it works. Here it is a SQLite database:

```console
$ agent-db init --user --engine sqlite
agent-db: user database user_alice (sqlite) is ready: agent-db sql --user reaches it from any folder
engine  version
------  -------
sqlite  3.51.0
```

From any folder, an agent can now write to it and read it back in a later session:

```console
$ agent-db sql --user "create table prefs (key text primary key, value text)"
$ agent-db sql --user "insert into prefs values ('commits', 'short messages')"
$ agent-db sql --user "select * from prefs"
commits|short messages
```

### Give a project a PostgreSQL database

`init` names a project's database after its folder unless you name one with `--db`. The first PostgreSQL database starts the server, which takes a few seconds:

```console
$ agent-db init ~/projects/api
agent-db: PostgreSQL server running on 127.0.0.1:54340 (PostgreSQL 18.7)
agent-db: ~/projects/api now uses postgres database api: agent-db sql in the folder
 database | login |  acts_as
----------+-------+-----------
 api      | alice | api_owner
```

Inside the project folder, or any folder below it, `agent-db sql` opens the project's database and takes `psql`'s arguments:

```console
$ cd ~/projects/api/src
$ agent-db sql -c "create table tasks (id serial primary key, title text, claimed_by text)"
CREATE TABLE
```

### Give a project a SQLite database

The same command with `--engine sqlite` creates a file instead, and `agent-db sql` then takes `sqlite3`'s arguments:

```console
$ agent-db init ~/projects/notes --engine sqlite
agent-db: ~/projects/notes now uses sqlite database notes: agent-db sql in the folder

$ cd ~/projects/notes
$ agent-db sql "create table tasks (id integer primary key, title text, claimed_by text)"
$ agent-db sql "insert into tasks (title) values ('a'), ('b')"
$ agent-db sql -header -column "select * from tasks"
id  title  claimed_by
--  -----  ----------
1   a
2   b
```

### Share a database between projects and agents

A second project uses an existing database when you give it the same `--db`. The database keeps its engine:

```console
$ agent-db init ~/projects/web --db api
agent-db: ~/projects/web now uses postgres database api: agent-db sql in the folder
```

On PostgreSQL, agents that work side by side should each set `PGAPPNAME` to their own name, so that the audit log and `pg_stat_activity` show which agent did what:

```console
$ cd ~/projects/web
$ PGAPPNAME=worker-1 agent-db sql -At -c "insert into tasks (title) values ('x') returning current_database(), current_setting('application_name')"
api|worker-1
```

Agents coordinate through tables rather than messages. On PostgreSQL, `for update skip locked` lets several workers claim tasks from one table without ever getting the same one. On SQLite, a writer waits for the previous one to finish; in a test, five sessions that wrote at the same moment all succeeded.

### See what is there

`agent-db list` shows each database with its engine, its size, and the native command that reaches it:

```console
$ agent-db list
database    engine    size    native client
----------  --------  ------  ---------------------------------------------
api         postgres  7.7 MB  psql service=api
notes       sqlite    8.0 kB  sqlite3 ~/.local/share/agent-db/notes.db
user_alice  sqlite    12 kB   sqlite3 ~/.local/share/agent-db/user_alice.db

User database: user_alice
Projects:
  ~/projects/api -> api
  ~/projects/notes -> notes
  ~/projects/web -> api
```

### Use the native client instead

`agent-db sql` is the usual way in, but agents and people can also use `psql` or `sqlite3` directly. `agent-db which` prints the command for the current folder's database:

```console
$ cd ~/projects/api && agent-db which
psql service=api
$ cd ~/projects/notes && agent-db which
sqlite3 ~/.local/share/agent-db/notes.db
```

### Save and restore a database

A snapshot is a file that holds one whole database, for either engine. Restoring it replaces the database, so anything made after the snapshot is gone:

```console
$ agent-db snapshot notes
~/.config/agent-db/snapshots/notes-20261212-113327.db

$ agent-db restore notes ~/.config/agent-db/snapshots/notes-20261212-113327.db
Replace sqlite database notes with ~/.config/agent-db/snapshots/notes-20261212-113327.db? Type yes: yes
agent-db: restored notes from ~/.config/agent-db/snapshots/notes-20261212-113327.db
```

## Commands

| Command | What it does |
|---|---|
| `init --user [--engine E]` | Sets up your user database |
| `init [folder] [--db NAME] [--engine E]` | Gives a project folder a database, or points it at an existing one |
| `sql [--user \| --db NAME] [args]` | Opens a database in `psql` or `sqlite3` and passes the arguments through |
| `which [--user \| --db NAME]` | Prints the native client command for a database |
| `list` | Lists the databases, their engines and sizes, and the projects that use them |
| `create <db> [--engine E]` / `drop <db>` | Creates or drops a database; `drop` asks first |
| `snapshot <db>` / `restore <db> <file>` | Saves a database to a file, or replaces it from one |
| `up` / `down` / `destroy` | Starts the PostgreSQL server, stops it, or deletes it with every PostgreSQL database |
| `status` / `logs` / `admin [db]` | Shows who is connected, follows the audit log, or opens `psql` as the administrator |
| `skill` / `config` | Prints the agent instructions, or shows where agent-db keeps its files |

## How it works

agent-db started as an experiment with a simple hypothesis: agents already know SQL well, so rather than design a memory system for them, we could give each one a real database, tell it the database is its own, and see what it builds. The early results are mixed in an instructive way. When a session is told about its databases and asked to use them, it does: in testing, one Sonnet session read the instructions and stored a fact in its user database, and another created a task table in a SQLite project database, both without help. Left to choose for itself, though, an agent may not reach for the database at all. Asked to "keep track of" a reading list, Claude Code saved the books to its built-in memory file instead, so how reliably agents choose the database on their own is still an open question. agent-db's job is to make the setup cheap and then stay out of the agent's way.

The most important design choice is ownership. An agent does not get a guest account with a list of tables it may touch. Each PostgreSQL database is owned by its own role, such as `api_owner`, and your login switches to that role whenever it connects, so the agent can create schemas, add triggers, install trusted extensions, or drop everything and start over. Whatever it builds belongs to the database rather than to the agent that happened to create it, which means the next agent on the project inherits all of it. The login is still not a superuser, so the agent's reach stops at its own databases and never extends to the server. A SQLite database gets the same treatment in a simpler form: it is a single file in `~/.local/share/agent-db/`, and the agent can do anything SQLite allows with it.

The second choice is scope, borrowed from the way people already sort what they know. Some things are worth remembering everywhere, such as how you like commit messages written, and those belong in the user database. Other things only make sense inside one project, such as which task is half done, and those belong in the project's database. agent-db keeps a small registry that maps project folders to databases, and `agent-db sql` checks the folder it runs in, or the nearest folder above it, against that registry, so the agent never has to remember a connection string. Outside any project it falls back to the user database, and setting `AGENT_DB=<name>` overrides the lookup when you want to be explicit.

Sharing follows from the same design. Projects that name the same database share it, and every agent working in a project shares that project's database automatically, so the database becomes the place where agents coordinate: they claim tasks, leave notes and read each other's results through tables rather than messages. The two engines handle a crowd differently. PostgreSQL locks individual rows, so many agents can write at the same moment. SQLite uses write-ahead logging, so readers never wait, but writers take turns, and `agent-db sql` makes each `sqlite3` wait up to five seconds for its turn instead of failing.

The diagram below shows how ownership works on the PostgreSQL side. Your one login acts as a different owner role in each database, and only the administrator creates those roles:

```mermaid
flowchart TB
  L[login: alice]
  L -- acts as --> UO[user_alice_owner] -- owns --> UD[(user_alice)]
  L -- acts as --> AO[api_owner] -- owns --> AD[(api)]
  ADM[postgres administrator] -. creates .-> UO
  ADM -. creates .-> AO
```

agent-db keeps its files in these places:

| Place | What agent-db keeps there |
|---|---|
| `~/.config/agent-db/` | The list of databases and projects, the PostgreSQL admin password, the generated `compose.yaml`, and snapshots |
| `~/.local/share/agent-db/` | SQLite database files |
| `~/.pg_service.conf` | One service per PostgreSQL database, plus `user`, inside a marked block |
| `~/.pgpass` | Your PostgreSQL login's password, inside a marked block |

agent-db leaves the rest of `~/.pg_service.conf` and `~/.pgpass` alone, and it saves a copy of each file the first time it changes it. It does not set a default database for every program, because libpq would then fill in the port and login of your other `psql` connections too.

The databases are separated for organization, not for security. Your one PostgreSQL login can reach every PostgreSQL database you have set up, and SQLite files are readable by your user, so an agent that names another project's database can use it.

## The PostgreSQL server

The server listens on 127.0.0.1:54340 and is tuned for many short sessions within about 1 GB of memory. Commits are asynchronous, so a crash can lose the last fraction of a second of commits, but it never corrupts data. `pg_stat_statements` records every query that each database has run, the server logs every statement that changes data, and statements are cancelled after 2 minutes. Each setting has a comment in `agent-db.mjs` that explains it.

For pgvector, choose the pgvector image on the first `up`, before any PostgreSQL database exists. The image cannot be changed later, because the two images sort text differently, which would break text indexes:

```bash
agent-db up --image docker.io/pgvector/pgvector:pg18
```

## Hosting on a managed service

agent-db can keep its PostgreSQL databases on a hosted service, such as Neon, Supabase or Amazon RDS, instead of in a local container. This lets agents on different machines share the same databases. Everything else works the same way: `init` creates the databases and your login on the hosted server, and agents still connect with `agent-db sql`. SQLite databases stay local files either way.

1. **Create the server and find its admin connection string.** The admin role needs `CREATEROLE` and `CREATEDB`, but it does not need to be a superuser. The default role that these services give you usually has both.

2. **Point agent-db at the server.** Pass the admin connection string to the first `up`. agent-db checks that it can connect, and it saves the connection string in `~/.config/agent-db/config`, which only you can read:

   ```bash
   agent-db up --url 'postgresql://admin:secret@db.example.com:5432/postgres?sslmode=require'
   ```

   agent-db connects with the URL's `sslmode`, or with `require` when the URL does not name one.

3. **Set up the user database and your projects as usual:**

   ```bash
   agent-db init --user
   agent-db init ~/projects/api
   ```

The `--url` option only applies to the first `up`. If you have already used the local container, either delete it with `agent-db destroy` first, or keep both setups side by side by giving the hosted one its own settings folder:

```bash
export AGENT_DB_HOME=~/.config/agent-db-hosted
agent-db up --url 'postgresql://admin:secret@db.example.com:5432/postgres'
```

Some things work differently on a hosted server:

- **The provider runs the server.** `down`, `destroy` and `logs` refer to the local container, so agent-db refuses them. The provider's console has the server's logs and settings.
- **Use the provider's backups.** `snapshot` and `restore` of a PostgreSQL database need a superuser, which hosted services do not give you. Most services offer backups, point-in-time restore or database branches instead.
- **Extensions depend on the provider.** agent-db tries to install `pg_stat_statements` and `vector` in every database as the admin. If the service refuses, `init` prints a warning and carries on without them.
- **Connections are limited.** Every agent session is one connection, and hosted plans often allow only a few dozen. If many agents work at once, connect through the service's connection pooler.

This mode has been tested against a local server with a non-superuser admin, but not yet against a hosted service.
