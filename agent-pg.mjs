#!/usr/bin/env node
// agent-pg: give an AI agent a PostgreSQL database of its own.
//
// It runs one small PostgreSQL server per user, in Docker or Podman (or uses a server you already have), holds one
// database per project, and connects a project folder to its database so that a bare psql there, such as the one
// Claude Code runs, reaches it with no flags and no password in the folder. It needs Node 18 or later and psql, and has
// no npm dependencies. Run `agent-pg help` for the commands.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '0.3.0';
const DEFAULT_PORT = '54340';
const DEFAULT_IMAGE = 'docker.io/library/postgres:18-alpine';
const PROJECT = 'agent-pg';

const HOME_DIR = process.env.AGENT_PG_HOME ||
  (process.platform === 'win32'
    ? path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'agent-pg')
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'agent-pg'));
const CONFIG = path.join(HOME_DIR, 'config');
const SERVICES = path.join(HOME_DIR, 'pg_service.conf');
const PASSFILE = path.join(HOME_DIR, 'pgpass');
const LINKS = path.join(HOME_DIR, 'links');
const COMPOSE_FILE = path.join(HOME_DIR, 'compose.yaml');
const SNAPSHOTS = path.join(HOME_DIR, 'snapshots');

function die(message) { console.error(`agent-pg: ${message}`); process.exit(1); }
function say(message) { console.error(`agent-pg: ${message}`); }

const INSTALL_HINTS = {
  psql: 'psql is not installed. On macOS: brew install libpq && brew link --force libpq. On Debian or Ubuntu: apt install postgresql-client. On Windows: install PostgreSQL from postgresql.org and add its bin folder to PATH.',
  pg_dump: 'pg_dump is not installed; it comes with psql.',
  pg_restore: 'pg_restore is not installed; it comes with psql.',
};

// Runs a program. By default its output goes to the terminal and a failure ends agent-pg with the program's status.
// capture: 'out' returns stdout and shows stderr; 'all' returns both and shows nothing. check: false returns on failure.
function run(cmd, args, { input, capture, env = {}, check = true } = {}) {
  const r = spawnSync(cmd, args, {
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    stdio: [input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture === 'all' ? 'pipe' : 'inherit'],
  });
  if (r.error) {
    if (r.error.code === 'ENOENT') die(INSTALL_HINTS[cmd] || `${cmd} is not installed`);
    throw r.error;
  }
  if (check && r.status !== 0) process.exit(r.status ?? 1);
  return r;
}

function exists(cmd) { return !spawnSync(cmd, ['--version'], { stdio: 'ignore' }).error; }

// ---------------------------------------------------------------------------------------------------------------------
// Configuration: HOME_DIR/config holds KEY=VALUE lines, and doubles as the env file of the compose project. A variable
// set in the environment wins over the file.

let cfg = {};

function loadConfig() {
  cfg = {};
  if (fs.existsSync(CONFIG)) {
    for (const line of fs.readFileSync(CONFIG, 'utf8').split(/\r?\n/)) {
      const i = line.indexOf('=');
      if (i > 0 && !line.startsWith('#')) cfg[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('AGENT_PG_') && v) cfg[k] = v;
  cfg.AGENT_PG_PORT ||= DEFAULT_PORT;
  cfg.AGENT_PG_IMAGE ||= DEFAULT_IMAGE;
}

function ensureHome() { fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 }); }

// Writes a file that only the user can read. Windows ignores the mode, and libpq does not check it there.
function writePrivate(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function setConfig(values) {
  ensureHome();
  writePrivate(CONFIG, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''));
}

const remote = () => Boolean(cfg.AGENT_PG_ADMIN_URL);

// The administrator's URL, to database db (default: the server's postgres database, or the one in AGENT_PG_ADMIN_URL).
function adminUrl(db) {
  if (remote()) {
    if (!db) return cfg.AGENT_PG_ADMIN_URL;
    const u = new URL(cfg.AGENT_PG_ADMIN_URL);
    u.pathname = `/${db}`;
    return u.toString();
  }
  if (!cfg.AGENT_PG_ADMIN_PASSWORD) die('no server yet: run agent-pg up');
  return `postgresql://postgres:${cfg.AGENT_PG_ADMIN_PASSWORD}@127.0.0.1:${cfg.AGENT_PG_PORT}/${db || 'postgres'}`;
}

const varArgs = (vars) => Object.entries(vars).flatMap(([k, v]) => ['-v', `${k}=${v}`]);

// Runs a script as the administrator, stopping at the first error. Notices are hidden; warnings are shown.
function adminSql(sql, vars = {}, db) {
  run('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...varArgs(vars), adminUrl(db)],
    { input: sql, capture: 'out', env: { PGOPTIONS: '-c client_min_messages=warning' } });
}

// Runs a query as the administrator and returns its rows as lines of text.
function adminQuery(sql, vars = {}) {
  return run('psql', ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', ...varArgs(vars), adminUrl()], { input: sql, capture: 'out' })
    .stdout.trim();
}

function serverReady() {
  return run('psql', ['-X', '-q', '-c', 'select 1', adminUrl()], { capture: 'all', check: false }).status === 0;
}

function ident(name, what) {
  if (!/^[a-z_][a-z0-9_]{0,50}$/.test(name)) die(`${what} must be lower-case letters, digits and _, starting with a letter: ${name}`);
}

// A folder name as a database or login name: lower case, other characters as _.
function nameOfDir(dir) {
  let n = path.basename(dir).toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!/^[a-z_]/.test(n)) n = `a_${n}`;
  return n.slice(0, 50);
}

// The SCRAM-SHA-256 verifier of a password. PostgreSQL stores a verifier as it is, so the password itself never reaches
// the server, its log or pg_stat_statements.
function scram(password) {
  const salt = crypto.randomBytes(16);
  const iterations = 4096;
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
  const stored = crypto.createHash('sha256').update(hmac(salted, 'Client Key')).digest();
  const b64 = (b) => b.toString('base64');
  return `SCRAM-SHA-256$${iterations}:${b64(salt)}$${b64(stored)}:${b64(hmac(salted, 'Server Key'))}`;
}

const newPassword = () => crypto.randomBytes(16).toString('hex');

// ---------------------------------------------------------------------------------------------------------------------
// Connection files: one service per login in SERVICES, its password in PASSFILE. Both stay in HOME_DIR, never in a
// project folder.

const readLines = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);

function readLinks() { return readLines(LINKS).map((l) => { const [dir, login, db] = l.split('\t'); return { dir, login, db }; }); }

function removeService(login) {
  if (fs.existsSync(SERVICES)) {
    const kept = fs.readFileSync(SERVICES, 'utf8').split(/(?=^\[)/m).filter((s) => !s.startsWith(`[${login}]\n`));
    fs.writeFileSync(SERVICES, kept.join(''));
  }
  if (fs.existsSync(PASSFILE)) {
    writePrivate(PASSFILE, readLines(PASSFILE).filter((l) => l.split(':')[3] !== login).map((l) => `${l}\n`).join(''));
  }
  if (fs.existsSync(LINKS)) {
    fs.writeFileSync(LINKS, readLinks().filter((l) => l.login !== login).map((l) => `${l.dir}\t${l.login}\t${l.db}\n`).join(''));
  }
}

function writeService(login, db, password) {
  let host = '127.0.0.1', port = cfg.AGENT_PG_PORT, sslmode;
  if (remote()) {
    const u = new URL(cfg.AGENT_PG_ADMIN_URL);
    host = u.hostname;
    port = u.port || '5432';
    sslmode = u.searchParams.get('sslmode') || 'require';
  }
  removeService(login);
  const lines = [`[${login}]`, `host=${host}`, `port=${port}`, `dbname=${db}`, `user=${login}`];
  if (sslmode) lines.push(`sslmode=${sslmode}`);
  fs.appendFileSync(SERVICES, `${lines.join('\n')}\n\n`);
  writePrivate(PASSFILE, readLines(PASSFILE).map((l) => `${l}\n`).join('') + `${host}:${port}:${db}:${login}:${password}\n`);
}

// The login that the current folder uses: PGSERVICE, or the one agent-pg init wrote for this folder.
function loginHere() {
  if (process.env.PGSERVICE) return process.env.PGSERVICE;
  const settings = path.join('.claude', 'settings.local.json');
  const login = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings, 'utf8')).env?.PGSERVICE : undefined;
  if (!login) die('this folder has no database: run agent-pg init, or set PGSERVICE');
  return login;
}

function psqlAs(login, args, cwd) {
  return run('psql', args, {
    check: false,
    env: { PGSERVICEFILE: SERVICES, PGPASSFILE: PASSFILE, PGSERVICE: login, PGAPPNAME: process.env.PGAPPNAME || login },
    ...(cwd ? { cwd } : {}),
  }).status;
}

// ---------------------------------------------------------------------------------------------------------------------
// Embedded files.

const COMPOSE_YAML = `# Written by agent-pg up; edits are replaced on the next up. Change settings in agent-pg itself.
# One small PostgreSQL 18 server, tuned for many short statements from many sessions within about 1 GB of memory.
services:
  postgres:
    image: \${AGENT_PG_IMAGE}
    environment:
      POSTGRES_PASSWORD: \${AGENT_PG_ADMIN_PASSWORD}
      POSTGRES_INITDB_ARGS: "--data-checksums"
    ports:
      - "127.0.0.1:\${AGENT_PG_PORT}:5432"
    volumes:
      - data:/var/lib/postgresql
    # Parallel queries take their shared memory from /dev/shm, which is 64 MB in a container by default.
    shm_size: 256mb
    stop_grace_period: 30s
    command:
      - postgres
      # Memory: a quarter of a 1 GB budget for the buffer cache; small per-sort memory because many sessions run at once.
      - -c
      - shared_buffers=256MB
      - -c
      - effective_cache_size=768MB
      - -c
      - work_mem=8MB
      - -c
      - maintenance_work_mem=128MB
      # Each agent session is a connection. Past a few hundred, put a pooler such as PgBouncer in front.
      - -c
      - max_connections=200
      # JIT compilation slows the short queries agents send; SSD storage makes random reads cheap.
      - -c
      - jit=off
      - -c
      - random_page_cost=1.1
      - -c
      - effective_io_concurrency=200
      # A commit returns before its WAL reaches disk: a crash can lose the last fraction of a second of commits, but
      # never corrupts the database.
      - -c
      - synchronous_commit=off
      - -c
      - wal_compression=lz4
      - -c
      - checkpoint_timeout=15min
      - -c
      - max_wal_size=2GB
      # pg_stat_statements keeps every distinct statement with its call count and timings.
      - -c
      - shared_preload_libraries=pg_stat_statements
      - -c
      - pg_stat_statements.max=10000
      - -c
      - pg_stat_statements.track=all
      # Audit: DDL and data-changing statements, with the session's login and application name, to a JSON log.
      - -c
      - logging_collector=on
      - -c
      - log_destination=jsonlog
      - -c
      - log_directory=log
      - -c
      - log_filename=postgresql-%Y-%m-%d.log
      - -c
      - log_rotation_size=100MB
      - -c
      - log_statement=mod
      - -c
      - log_min_duration_statement=1000
    healthcheck:
      # Over TCP, because on first start the image runs a temporary server that listens only on the socket.
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]
      interval: 1s
      timeout: 3s
      retries: 60
    restart: unless-stopped
volumes:
  data:
`;

// An administrator that is not a superuser, as on most managed services, acts as the owner role where only the owner
// may act. A superuser stays one, so that DROP DATABASE ... WITH (FORCE) can end other logins' sessions.
const AS_OWNER = String.raw`SELECT format('SET ROLE %I', :'owner') WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec`;

// Creates a database and the role that owns it, as the administrator. Safe to run again. Variables: db, owner.
const CREATE_SQL = String.raw`SELECT format('CREATE ROLE %I NOLOGIN', :'owner')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'owner') \gexec
-- PostgreSQL 16 and later do not let a role's creator act as it by default, which an administrator that is not a
-- superuser needs in order to make it a database's owner.
SELECT format('GRANT %I TO CURRENT_USER WITH SET TRUE, INHERIT FALSE', :'owner')
WHERE NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) \gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'db', :'owner')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'db') \gexec
${AS_OWNER}
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
-- That administrator still needs to connect, to install extensions.
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db', session_user) WHERE current_user <> session_user \gexec
RESET ROLE;
\connect :"db"
-- Neither extension is trusted, so the administrator installs them; a managed server may refuse, and setup goes on.
DO $$ BEGIN CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-pg: could not install pg_stat_statements: %', SQLERRM; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN CREATE EXTENSION IF NOT EXISTS vector; END IF;
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-pg: could not install vector: %', SQLERRM; END $$;
`;

// Creates or updates one agent's login to a database. Variables: login, owner, db, password (a SCRAM verifier).
// In that database the login switches to the owner role at sign-on, so every login of the database can change every
// object in it, and what it creates belongs to the owner. session_user, pg_stat_activity and the log still name the login.
const LOGIN_SQL = String.raw`SELECT format('CREATE ROLE %I LOGIN', :'login')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'login') \gexec
ALTER ROLE :"login" PASSWORD :'password';
GRANT :"owner" TO :"login";
ALTER ROLE :"login" IN DATABASE :"db" SET role = :'owner';
ALTER ROLE :"login" SET statement_timeout = '2min';
ALTER ROLE :"login" SET idle_in_transaction_session_timeout = '5min';
${AS_OWNER}
GRANT CONNECT ON DATABASE :"db" TO :"login";
RESET ROLE;
`;

const SKILL_MD = `---
name: agent-pg
description: You have a PostgreSQL database of your own, reached with psql. Use it whenever keeping, organizing, sharing or querying information would help your work, such as notes, state, findings, plans, task lists or data you collect, across sessions and with other agents.
---

# Your database

\`psql\` in this environment connects to a PostgreSQL database that belongs to you. It holds only what you, and any other agents that share it, have put there. You own the database and its \`public\` schema, so you can create, change and drop tables, views, functions, schemas, indexes and triggers, and install trusted extensions such as \`pg_trgm\`, \`ltree\` and \`pgcrypto\`. How you organize it is up to you; nobody else depends on its layout.

The connection needs no flags or password, because \`PGSERVICE\` and the files it names are already set. \`\\conninfo\` shows where you are connected.

Some facts that are useful to know:

- **What is already there.** Earlier sessions may have left tables behind. \`\\dt+\`, \`\\dv\`, \`\\df\`, \`\\dn\` and \`\\d+ <name>\` show them, along with any comments written with \`COMMENT ON\`. \`\\dx\` lists the installed extensions.
- **What has run before.** The \`pg_stat_statements\` view, when installed, lists every distinct statement that sessions of this database have run, with its call count, rows and timings.
- **Who else is here.** Other agents may share the database at the same time. \`pg_stat_activity\` shows the current sessions, and \`session_user\` and \`application_name\` say which agent each one is. Your own name is in \`PGAPPNAME\`.
- **Limits.** \`\\drds\` shows the limits on your login. A statement that runs longer than \`statement_timeout\` is cancelled, and a session that stays idle inside an open transaction longer than \`idle_in_transaction_session_timeout\` is ended.
- **Changes are logged.** The server records every statement that changes tables or data, with the session that sent it, for the person who runs it.

## Managing databases

The \`agent-pg\` command set this database up, and it manages the server it runs on. \`agent-pg help\` lists its commands. These are the ones you are most likely to use:

- \`agent-pg status\` shows whether the server is running and who is connected, and \`agent-pg up\` starts it if it is not.
- \`agent-pg list\` shows every database on the server, with its logins, its size and the folders that use it.
- \`agent-pg snapshot <db>\` saves a database to a file, which is worth doing before a large change.
- \`agent-pg create <db>\` makes another database, and \`agent-pg init <folder> --db <db>\` gives a folder, and the agent working in it, a login to a database.
- \`agent-pg logs\` follows the server's log of changes.

\`agent-pg admin\` connects as the server's administrator, who can read and change every database. You do not need it for your own database. \`restore\`, \`drop\` and \`destroy\` delete data for good, so ask the person running you before you run them.

If the database cannot be reached, or something here does not match what you find, tell the person running you rather than working around it.
`;

// ---------------------------------------------------------------------------------------------------------------------
// Server.

function compose(args, opts) {
  let engine = cfg.AGENT_PG_ENGINE;
  if (!engine) {
    if (exists('docker')) engine = 'docker';
    else if (exists('podman')) engine = 'podman';
    else die('neither docker nor podman is installed; or use a PostgreSQL server you have with agent-pg up --url');
  }
  return run(engine, ['compose', '-p', PROJECT, '-f', COMPOSE_FILE, '--env-file', CONFIG, ...args],
    { ...opts, env: { PODMAN_COMPOSE_WARNING_LOGS: 'false' } });
}

function notContainer(message) { if (remote()) die(message); }

const hostOf = (url) => new URL(url).hostname;

function cmdUp(opts) {
  loadConfig();
  if (!fs.existsSync(CONFIG)) {
    const values = {
      AGENT_PG_PORT: opts.port || cfg.AGENT_PG_PORT,
      // The image is fixed for the life of the data: Alpine and Debian images sort text differently, which breaks indexes.
      AGENT_PG_IMAGE: opts.image || cfg.AGENT_PG_IMAGE,
    };
    if (opts.url) values.AGENT_PG_ADMIN_URL = opts.url;
    else values.AGENT_PG_ADMIN_PASSWORD = newPassword();
    setConfig(values);
    say(`wrote ${CONFIG}`);
  } else if (opts.url || opts.port || opts.image) {
    die(`the server is already configured in ${CONFIG}: --url, --port and --image apply only to the first up`);
  }
  loadConfig();
  if (remote()) {
    if (!serverReady()) die('cannot connect to the server in AGENT_PG_ADMIN_URL as the administrator');
    say(`using the PostgreSQL server at ${hostOf(cfg.AGENT_PG_ADMIN_URL)}`);
    return;
  }
  fs.writeFileSync(COMPOSE_FILE, COMPOSE_YAML);
  const r = compose(['up', '-d', '--wait', '--quiet-pull'], { capture: 'all', check: false });
  if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); process.exit(r.status ?? 1); }
  say(`server running on 127.0.0.1:${cfg.AGENT_PG_PORT} (PostgreSQL ${adminQuery('show server_version')})`);
}

function ensureUp() {
  loadConfig();
  if (fs.existsSync(CONFIG) && serverReady()) return;
  if (remote()) die('cannot connect to the server in AGENT_PG_ADMIN_URL as the administrator');
  cmdUp({});
  loadConfig();
}

function cmdDown() {
  loadConfig(); notContainer("this server is not a container of agent-pg's");
  compose(['down']);
  say('stopped; the data is kept, and agent-pg up starts it again');
}

async function cmdDestroy() {
  loadConfig(); notContainer("this server is not a container of agent-pg's: drop databases with agent-pg drop");
  await confirm('Delete the server, every database in it and its connection files for good?', 'deleted');
  compose(['down', '--volumes']);
  for (const f of [SERVICES, PASSFILE, LINKS, CONFIG, COMPOSE_FILE]) fs.rmSync(f, { force: true });
  say('deleted; folders that agent-pg init set up need agent-pg init again');
}

function cmdLogs(lines = '50') {
  loadConfig(); notContainer("the server's logs are in your provider's console");
  compose(['exec', 'postgres', 'sh', '-c', 'tail -n "$1" -F "$(ls -t "$PGDATA"/log/*.json | head -1)"', 'sh', lines]);
}

function cmdStatus() {
  loadConfig();
  if (!fs.existsSync(CONFIG)) { say('no server yet: run agent-pg up or agent-pg init'); return; }
  if (remote()) say(`server: ${hostOf(cfg.AGENT_PG_ADMIN_URL)} (not a container)`);
  else compose(['ps']);
  if (!serverReady()) die('the server does not answer');
  run('psql', ['-X', adminUrl(), '-c', `select datname as database, coalesce(nullif(application_name, ''), '-') as app,
      usename as login, state, count(*) from pg_stat_activity
    where backend_type = 'client backend' and pid <> pg_backend_pid() group by 1, 2, 3, 4 order by 1, 5 desc`]);
}

function needSuperuser(what) {
  if (adminQuery('select rolsuper from pg_roles where rolname = current_user') !== 't') {
    die(`${what} needs a superuser administrator; on a managed server, use the provider's backups or branches instead`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Databases and logins.

function createDb(db) {
  ident(db, 'a database name');
  adminSql(CREATE_SQL, { db, owner: `${db}_owner` });
  if (adminQuery("select count(*) from pg_database where datname = :'db'", { db }) !== '1') die(`could not create database ${db}`);
}

function cmdCreate(db) {
  if (!db) die('usage: agent-pg create <database>');
  ensureUp();
  createDb(db);
  say(`database ${db} is ready; connect a folder to it with agent-pg init <folder> --db ${db}`);
}

function cmdInit(folder, opts) {
  const dir = path.resolve(folder || '.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`no such folder: ${dir}`);
  const db = opts.db || nameOfDir(dir);
  const login = opts.login || nameOfDir(dir);
  ident(db, 'a database name');
  ident(login, 'a login name');
  if (login.endsWith('_owner')) die('a login name cannot end in _owner');
  // Folders with the same name would otherwise share a login, and the second would move the first to its database.
  const other = readLinks().find((l) => l.login === login && l.dir !== dir);
  if (other) die(`login ${login} already belongs to ${other.dir}; give this folder another with --login`);
  ensureUp();
  createDb(db);
  const password = newPassword();
  adminSql(LOGIN_SQL, { login, owner: `${db}_owner`, db, password: scram(password) });
  writeService(login, db, password);
  fs.appendFileSync(LINKS, `${dir}\t${login}\t${db}\n`);

  // The folder gets no credentials: Claude Code's local settings point psql at the files in HOME_DIR.
  const skillDir = path.join(dir, '.claude', 'skills', 'agent-pg');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), SKILL_MD);
  const settingsFile = path.join(dir, '.claude', 'settings.local.json');
  const settings = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
  settings.env = { ...settings.env, PGSERVICEFILE: SERVICES, PGPASSFILE: PASSFILE, PGSERVICE: login, PGAPPNAME: login };
  settings.permissions ??= {};
  settings.permissions.allow ??= [];
  if (!settings.permissions.allow.includes('Bash(psql:*)')) settings.permissions.allow.push('Bash(psql:*)');
  fs.writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`);

  say(`${dir} now uses database ${db} as login ${login}`);
  psqlAs(login, ['-X', '-c', 'select session_user as login, current_user as acts_as, current_database() as database'], dir);
}

function cmdList() {
  ensureUp();
  run('psql', ['-X', adminUrl(), '-c', `select d.datname as database,
      coalesce((select string_agg(m.rolname, ', ' order by m.rolname) from pg_auth_members am join pg_roles m on m.oid = am.member
                where am.roleid = d.datdba and m.rolcanlogin and am.inherit_option), '') as logins,
      case when has_database_privilege(d.datname, 'CONNECT') then pg_size_pretty(pg_database_size(d.datname)) end as size
    from pg_database d join pg_roles o on o.oid = d.datdba where o.rolname = d.datname || '_owner' order by 1`]);
  const links = readLinks().sort((a, b) => a.dir.localeCompare(b.dir));
  if (links.length) {
    console.log('Folders:');
    for (const l of links) console.log(`  ${l.dir} -> ${l.db} (login ${l.login})`);
  }
}

async function cmdDrop(db) {
  if (!db) die('usage: agent-pg drop <database>');
  ident(db, 'a database name');
  ensureUp();
  await confirm(`Drop database ${db} and every table in it for good?`, 'dropped');
  // The logins that belong to no other database go with it; the administrator never does.
  const logins = adminQuery(String.raw`select m.rolname from pg_auth_members am
      join pg_roles m on m.oid = am.member join pg_roles o on o.oid = am.roleid
    where o.rolname = :'owner' and m.rolcanlogin and am.inherit_option and m.rolname <> current_user
      and not exists (select 1 from pg_auth_members a2 join pg_roles o2 on o2.oid = a2.roleid
                      where a2.member = m.oid and a2.inherit_option and o2.rolname <> :'owner' and o2.rolname like '%\_owner')`,
  { owner: `${db}_owner` }).split('\n').filter(Boolean);
  adminSql(`${AS_OWNER}\nDROP DATABASE IF EXISTS :"db" WITH (FORCE);\nRESET ROLE;\nDROP ROLE IF EXISTS :"owner";\n`,
    { db, owner: `${db}_owner` });
  for (const login of logins) {
    adminSql('DROP ROLE IF EXISTS :"login";', { login });
    removeService(login);
  }
  say(`dropped database ${db}${logins.length ? ` and its logins: ${logins.join(' ')}` : ''}`);
}

function cmdPsql(args) {
  loadConfig();
  process.exit(psqlAs(loginHere(), args));
}

function cmdAdmin(args) {
  loadConfig();
  const db = args[0] && !args[0].startsWith('-') ? args.shift() : undefined;
  process.exit(run('psql', [adminUrl(db), ...args], { check: false }).status ?? 1);
}

function cmdSnapshot(db) {
  if (!db) die('usage: agent-pg snapshot <database>');
  ident(db, 'a database name');
  loadConfig();
  needSuperuser('snapshot');
  fs.mkdirSync(SNAPSHOTS, { recursive: true });
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const file = path.join(SNAPSHOTS, `${db}-${stamp}.dump`);
  run('pg_dump', ['-Fc', '-d', adminUrl(db), '-f', file]);
  console.log(file);
}

async function cmdRestore(db, file) {
  if (!db || !file || !fs.existsSync(file)) die('usage: agent-pg restore <database> <snapshot file>');
  ident(db, 'a database name');
  loadConfig();
  needSuperuser('restore');
  await confirm(`Replace database ${db} with ${file}?`, 'restored');
  // Drop the database and create it again from the snapshot, so that objects made after the snapshot go too. The
  // snapshot carries the database's owner, grants, login settings and extensions.
  adminSql('DROP DATABASE IF EXISTS :"db" WITH (FORCE);', { db });
  run('pg_restore', ['--create', '--exit-on-error', '-d', adminUrl(), file]);
  say(`restored ${db} from ${file}`);
}

function cmdConfig() {
  loadConfig();
  console.log(`agent-pg ${VERSION}
folder       ${HOME_DIR}  (set AGENT_PG_HOME to use another)
config       ${CONFIG}
services     ${SERVICES}
passwords    ${PASSFILE}
snapshots    ${SNAPSHOTS}
server       ${remote() ? 'an existing server, from AGENT_PG_ADMIN_URL' : `a container on 127.0.0.1:${cfg.AGENT_PG_PORT}, image ${cfg.AGENT_PG_IMAGE}`}`);
}

// Asks for "yes" on the terminal, or reads it from piped input; anything else, or no input, stops.
function confirm(question, what) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let answered = false;
    rl.on('close', () => { if (!answered) die(`nothing ${what}`); });
    rl.question(`${question} Type yes: `, (answer) => {
      answered = true;
      rl.close();
      if (answer.trim() === 'yes') resolve(); else die(`nothing ${what}`);
    });
  });
}

const USAGE = `agent-pg ${VERSION}: give an AI agent a PostgreSQL database of its own

Set up a folder (starts the server the first time):
  agent-pg init [folder] [--db NAME] [--login NAME]
      Creates the folder's database (named after the folder unless --db names one) and a login for it, and writes
      .claude/settings.local.json and the agent-pg skill, so psql in the folder reaches the database. Give several
      folders the same --db to let their agents share one database.

Databases:
  agent-pg list                        Databases, their logins and sizes, and the folders set up
  agent-pg create <db>                 Create a database without setting up a folder
  agent-pg drop <db>                   Drop a database and the logins only it used
  agent-pg snapshot <db>               Save a database to the snapshots folder
  agent-pg restore <db> <file>         Replace a database with a snapshot
  agent-pg psql [args]                 psql as the current folder's login
  agent-pg admin [db] [args]           psql as the administrator

Server:
  agent-pg up [--port N] [--image IMAGE] [--url ADMIN_URL]
      Start the server. The options apply to the first up only: --url uses a PostgreSQL server you already have,
      such as a managed one, instead of a container.
  agent-pg down | destroy | status | logs [lines]

Other:
  agent-pg skill                       Print the skill, to install it for another agent
  agent-pg config                      Show where agent-pg keeps its files

Files live in ${HOME_DIR}.`;

// Splits arguments into positional ones and the --name value options a command accepts.
function parse(args, names) {
  const opts = {}, rest = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : null;
    if (name === null) { rest.push(args[i]); continue; }
    if (!names.includes(name)) die(`unknown option ${args[i]}`);
    if (args[i + 1] === undefined) die(`${args[i]} needs a value`);
    opts[name] = args[++i];
  }
  return { opts, rest };
}

async function main([command = 'help', ...args]) {
  switch (command) {
    case 'init': { const { opts, rest } = parse(args, ['db', 'login']); if (rest.length > 1) die('init takes one folder'); return cmdInit(rest[0], opts); }
    case 'list': case 'ls': return cmdList();
    case 'create': return cmdCreate(args[0]);
    case 'drop': return cmdDrop(args[0]);
    case 'snapshot': return cmdSnapshot(args[0]);
    case 'restore': return cmdRestore(args[0], args[1]);
    case 'psql': return cmdPsql(args);
    case 'admin': return cmdAdmin(args);
    case 'up': { const { opts, rest } = parse(args, ['url', 'port', 'image']); if (rest.length) die(`up: unexpected ${rest[0]}`); return cmdUp(opts); }
    case 'down': return cmdDown();
    case 'destroy': return cmdDestroy();
    case 'status': return cmdStatus();
    case 'logs': return cmdLogs(args[0]);
    case 'skill': return process.stdout.write(SKILL_MD);
    case 'config': return cmdConfig();
    case 'version': case '--version': return console.log(`agent-pg ${VERSION}`);
    case 'help': case '-h': case '--help': return console.log(USAGE);
    default: console.error(USAGE); process.exit(2);
  }
}

await main(process.argv.slice(2));
