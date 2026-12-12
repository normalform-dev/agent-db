-- Creates the agent's login role and its database, as an administrator. Safe to run again: it only fills in what is missing
-- and resets the password. ./agent-pg runs it with these psql variables: role, db, password.
\set ON_ERROR_STOP on
-- Keep this session out of the audit log, which would otherwise record the password in plain text.
SET log_statement = 'none';

SELECT format('CREATE ROLE %I LOGIN', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role') \gexec
ALTER ROLE :"role" PASSWORD :'password';

-- Limits the agent can see with \drds and plan around. A statement that runs longer is cancelled; a session that sits
-- inside an open transaction is ended, so a stalled agent cannot hold locks that other agents wait on.
ALTER ROLE :"role" SET statement_timeout = '2min';
ALTER ROLE :"role" SET idle_in_transaction_session_timeout = '5min';

-- Lets the agent read every session's statements in pg_stat_statements and pg_stat_activity, not only its own.
GRANT pg_read_all_stats TO :"role";

SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;

\connect :"db"
-- pg_stat_statements is not a trusted extension, so the administrator installs it. The owner of the database can
-- install trusted extensions, such as pg_trgm, ltree and pgcrypto, itself.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
-- pgvector is not trusted either. Install it when the image has it (AGENT_PG_IMAGE=docker.io/pgvector/pgvector:pg18).
SELECT 'CREATE EXTENSION IF NOT EXISTS vector'
WHERE EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') \gexec
ALTER SCHEMA public OWNER TO :"role";
