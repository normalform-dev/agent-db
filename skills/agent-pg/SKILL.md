---
name: agent-pg
description: You have PostgreSQL databases of your own, reached with psql - a user database that follows you across every project, and a database for the project you are working in, shared with the other agents working there. Use them whenever keeping, organizing, sharing or querying information would help, such as notes, learnings, state, findings, plans, task lists or data you collect.
---

# Your databases

You have PostgreSQL databases that belong to you. They hold only what you and other agents have put there. You own each one and its `public` schema, so you can create, change and drop tables, views, functions, schemas, indexes and triggers, and install trusted extensions such as `pg_trgm`, `ltree` and `pgcrypto`. How you organize them is up to you.

- **Your user database**, `psql service=user`, is reachable from anywhere, like user memory. Keep what is worth having in every project: what you learn about the person you work with, their preferences, and lessons that are not tied to one project.
- **The project database**, `agent-pg psql` run inside the project folder, belongs to the project you are working in. Every agent working on the project uses it, and other projects may share it. Keep the project's own state, findings, plans and task lists there. `agent-pg psql` passes its arguments to psql, so `agent-pg psql -c "..."` and `agent-pg psql -f file.sql` work. Outside a project folder it connects to your user database.

No passwords are needed. `\conninfo` shows where you are connected, and `agent-pg list` shows every database and the projects that use them.

Some facts that are useful to know:

- **What is already there.** Earlier sessions may have left tables behind. `\dt+`, `\dv`, `\df`, `\dn` and `\d+ <name>` show them, along with any comments written with `COMMENT ON`. `\dx` lists the installed extensions.
- **What has run before.** The `pg_stat_statements` view, when installed, lists every distinct statement that sessions of the database have run, with its call count, rows and timings.
- **Other agents.** Several agents may use a database at the same time; `pg_stat_activity` shows the sessions. They share one login, so if you work alongside other agents, set `PGAPPNAME` to your own name (`PGAPPNAME=reviewer agent-pg psql ...`), and `application_name` then says which agent each session and change belongs to.
- **Limits.** `\drds` shows the limits on your login. A statement that runs longer than `statement_timeout` is cancelled, and a session that stays idle inside an open transaction longer than `idle_in_transaction_session_timeout` is ended.
- **Changes are logged.** The server records every statement that changes tables or data, with the session that sent it, for the person who runs it.

## Managing databases

The `agent-pg` command manages these databases and the server they run on. `agent-pg help` lists its commands. These are the ones you are most likely to use:

- `agent-pg status` shows whether the server is running and who is connected, and `agent-pg up` starts it if it is not.
- `agent-pg list` shows every database on the server, with its size and the projects that use it.
- `agent-pg snapshot <db>` saves a database to a file, which is worth doing before a large change.
- `agent-pg init <folder>` gives a project folder its own database, and `agent-pg init <folder> --db <db>` points it at an existing one.
- `agent-pg logs` follows the server's log of changes.

`agent-pg admin` connects as the server's administrator, who can read and change every database. You do not need it for your own databases. `restore`, `drop` and `destroy` delete data for good, so ask the person running you before you run them.

If a database cannot be reached, or something here does not match what you find, tell the person running you rather than working around it.
