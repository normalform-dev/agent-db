---
name: agent-db
description: You have databases of your own, in PostgreSQL or SQLite, opened with `agent-db sql` - a user database that follows you across every project, and a database for the project you are working in, shared with the other agents working there. Use them whenever keeping, organizing, sharing or querying information would help, such as notes, learnings, state, findings, plans, task lists or data you collect.
---

# Your databases

You have databases that belong to you. They hold only what you and other agents have put there, and how you organize them is up to you. You can create, change and drop tables, views, indexes and triggers in them.

- **The project database** belongs to the project you are working in. Every agent working on the project uses it, and other projects may share it. Keep the project's own state, findings, plans and task lists there.
- **Your user database** is reachable from every project, like user memory. Keep what is worth having anywhere: what you learn about the person you work with, their preferences, and lessons that are not tied to one project.

## Opening a database

`agent-db sql` opens the current project's database, and `agent-db sql --user` opens your user database. Outside a project folder, `agent-db sql` opens the user database too. No passwords or paths are needed.

Each database is either PostgreSQL or SQLite, and `agent-db sql` starts that engine's own client, `psql` or `sqlite3`, passing every other argument through unchanged. Use the client's usual arguments:

```bash
agent-db sql -c "select count(*) from tasks"            # PostgreSQL: psql arguments
agent-db sql "select count(*) from tasks"               # SQLite: sqlite3 arguments
agent-db sql --user -f notes.sql                        # PostgreSQL: run a file
agent-db sql --user < notes.sql                         # SQLite: run a file
```

`agent-db list` shows every database with its engine. If you need the native client directly, `agent-db which` prints the command, such as `psql service=api` or `sqlite3 ~/.local/share/agent-db/api.db`.

## What is useful to know

- **What is already there.** Earlier sessions may have left tables behind. In psql, `\dt+`, `\dv`, `\df` and `\d+ <name>` show them, with any comments written with `COMMENT ON`. In sqlite3, `.tables` and `.schema <name>` do.
- **PostgreSQL databases.** You own the database and its `public` schema, and you can install trusted extensions such as `pg_trgm`, `ltree` and `pgcrypto` (`\dx` lists the installed ones). The `pg_stat_statements` view lists every distinct statement that sessions of the database have run. `\drds` shows your limits: a statement that runs longer than `statement_timeout` is cancelled, and a session left idle inside an open transaction is ended. The server logs every statement that changes data, with the session that sent it.
- **SQLite databases.** A SQLite database is one file. Many sessions can read it at once, but only one can write at a time, and `agent-db sql` waits up to five seconds for another session's write to finish. Keep write transactions short. SQLite has JSON functions and full-text search (FTS5).
- **Other agents.** Several agents may use a database at the same time. On PostgreSQL, set `PGAPPNAME` to your own name (`PGAPPNAME=reviewer agent-db sql ...`) so that `pg_stat_activity` and the change log say which agent each session belongs to. On SQLite, record who did what in your own columns.

## Managing databases

The `agent-db` command also manages the databases. `agent-db help` lists its commands. These are the ones you are most likely to use:

- `agent-db list` shows every database, with its engine, size and the projects that use it.
- `agent-db snapshot <db>` saves a database to a file, which is worth doing before a large change.
- `agent-db init <folder>` gives a project folder its own database, and `--db <db>` points it at an existing one.
- `agent-db status` shows whether the PostgreSQL server is running and who is connected.

`restore`, `drop` and `destroy` delete data for good, so ask the person running you before you run them. `agent-db admin` connects as the PostgreSQL administrator, which you do not need for your own databases.

If a database cannot be reached, or something here does not match what you find, tell the person running you rather than working around it.
