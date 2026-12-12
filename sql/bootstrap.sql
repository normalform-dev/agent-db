-- Creates the agent's login role and its database, as an administrator. Safe to run again: it only fills in what is missing
-- and resets the password. ./agent-pg runs it with these psql variables: role, db, and password, a SCRAM verifier.
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I LOGIN', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'role') \gexec
ALTER ROLE :"role" PASSWORD :'password';
-- An administrator that is not a superuser, as on most managed services, must be able to act as the role to make it
-- the database's owner. PostgreSQL 16 and later do not grant that to the role's creator by default.
SELECT format('GRANT %I TO CURRENT_USER WITH SET TRUE, INHERIT FALSE', :'role')
WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec

-- Limits the agent can see with \drds and plan around. A statement that runs longer is cancelled; a session that sits
-- inside an open transaction is ended, so a stalled agent cannot hold locks that other agents wait on.
ALTER ROLE :"role" SET statement_timeout = '2min';
ALTER ROLE :"role" SET idle_in_transaction_session_timeout = '5min';

-- Lets the agent read every session's statements in pg_stat_statements and pg_stat_activity, not only its own.
-- A managed server may refuse the grant; the agent then sees only its own statements, and setup goes on.
SELECT format($f$DO $d$ BEGIN GRANT pg_read_all_stats TO %I;
  EXCEPTION WHEN insufficient_privilege THEN RAISE WARNING 'agent-pg: could not grant pg_read_all_stats: %%', SQLERRM; END $d$$f$,
  :'role') \gexec

SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;

\connect :"db"
-- pg_stat_statements is not a trusted extension, so the administrator installs it. The owner of the database can
-- install trusted extensions, such as pg_trgm, ltree and pgcrypto, itself.
DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-pg: could not install pg_stat_statements: %', SQLERRM; END $$;
-- pgvector is not trusted either. Install it when the image has it (AGENT_PG_IMAGE=docker.io/pgvector/pgvector:pg18).
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN CREATE EXTENSION IF NOT EXISTS vector; END IF;
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-pg: could not install vector: %', SQLERRM; END $$;
-- The public schema belongs to pg_database_owner (PostgreSQL 15 and later), which is the agent, so it needs no change.
