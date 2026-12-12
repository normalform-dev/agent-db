-- Adds a login of its own for one more agent that shares the database. ./agent-pg add-agent runs it with these psql
-- variables: name (the new login), role (the database's owner role), db, and password, a SCRAM verifier.
-- The login is a member of the owner role and switches to it at sign-on, so every agent can change every object,
-- and the objects it creates belong to the owner role. session_user and the logs still name the login.
\set ON_ERROR_STOP on

SELECT format('CREATE ROLE %I LOGIN IN ROLE %I', :'name', :'role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'name') \gexec
ALTER ROLE :"name" PASSWORD :'password';
ALTER ROLE :"name" SET role = :'role';
ALTER ROLE :"name" SET statement_timeout = '2min';
ALTER ROLE :"name" SET idle_in_transaction_session_timeout = '5min';
SELECT format($f$DO $d$ BEGIN GRANT pg_read_all_stats TO %I;
  EXCEPTION WHEN insufficient_privilege THEN RAISE WARNING 'agent-pg: could not grant pg_read_all_stats: %%', SQLERRM; END $d$$f$,
  :'name') \gexec
GRANT CONNECT ON DATABASE :"db" TO :"name";
