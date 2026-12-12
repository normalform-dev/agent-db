---
name: agent-pg
description: You have a PostgreSQL database of your own, reached with psql. Use it whenever keeping, organizing, sharing or querying information would help your work, such as notes, state, findings, plans, task lists or data you collect, across sessions and with other agents.
---

# Your database

`psql` in this environment connects to a PostgreSQL database that belongs to you. It holds only what you, and any other agents that share it, have put there. You own the database and its `public` schema, so you can create, change and drop tables, views, functions, schemas, indexes and triggers, and install trusted extensions such as `pg_trgm`, `ltree` and `pgcrypto`. How you organize it is up to you; nobody else depends on its layout.

The connection needs no flags or password, because `PGSERVICE` and the files it names are already set. `\conninfo` shows where you are connected.

Some facts that are useful to know:

- **What is already there.** Earlier sessions may have left tables behind. `\dt+`, `\dv`, `\df`, `\dn` and `\d+ <name>` show them, along with any comments written with `COMMENT ON`. `\dx` lists the installed extensions.
- **What has run before.** The `pg_stat_statements` view lists every distinct statement the server has run, with its call count, rows and timings, for every session.
- **Who else is here.** Other agents may share the database at the same time. `pg_stat_activity` shows the current sessions, and `session_user` and `application_name` say which agent each one is. Your own name is in `PGAPPNAME`.
- **Limits.** `\drds` shows the limits on your role. A statement that runs longer than `statement_timeout` is cancelled, and a session that stays idle inside an open transaction longer than `idle_in_transaction_session_timeout` is ended.
- **Changes are logged.** The server records every statement that changes tables or data, with the session that sent it, for the person who runs it.

If the database cannot be reached, or something here does not match what you find, tell the person running you rather than working around it.
