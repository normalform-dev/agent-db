#!/usr/bin/env node
// agent-pg: give AI agents PostgreSQL databases of their own, for any agent that can run psql.
//
// One small PostgreSQL server per user, in Docker or Podman (or a server you already have), holds:
//   - a user database, reachable from anywhere with `psql service=user`, like user memory;
//   - a database per project, reached with `agent-pg psql` inside the project, which every agent working on the
//     project shares, and which several projects can share.
// Each person has one login on the server. Connection details go in a marked block of ~/.pg_service.conf and ~/.pgpass,
// so psql and every other libpq client find them, and nothing is written into project folders or agent settings.
// Needs Node 18 or later and psql, and has no npm dependencies. Run `agent-pg help` for the commands.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const VERSION = '0.4.0';
const DEFAULT_PORT = '54340';
const DEFAULT_IMAGE = 'docker.io/library/postgres:18-alpine';
const PROJECT = 'agent-pg';

const HOME_DIR = process.env.AGENT_PG_HOME ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'agent-pg');
const CONFIG = path.join(HOME_DIR, 'config');
const LINKS = path.join(HOME_DIR, 'links');
const COMPOSE_FILE = path.join(HOME_DIR, 'compose.yaml');
const SNAPSHOTS = path.join(HOME_DIR, 'snapshots');
// libpq's own files, so that psql finds the services from any folder and any program.
const SERVICE_FILE = process.env.PGSERVICEFILE || path.join(os.homedir(), '.pg_service.conf');
const PASS_FILE = process.env.PGPASSFILE || path.join(os.homedir(), '.pgpass');
const BEGIN = '# >>> agent-pg: managed by agent-pg, edits are replaced >>>';
const END = '# <<< agent-pg <<<';

function die(message) { console.error(`agent-pg: ${message}`); process.exit(1); }
function say(message) { console.error(`agent-pg: ${message}`); }

const INSTALL_HINTS = {
  psql: 'psql is not installed. On macOS: brew install libpq && brew link --force libpq. On Debian or Ubuntu: apt install postgresql-client.',
  pg_dump: 'pg_dump is not installed; it comes with psql.',
  pg_restore: 'pg_restore is not installed; it comes with psql.',
};

// Runs a program. By default its output goes to the terminal and a failure ends agent-pg with the program's status.
// capture: 'out' returns stdout and shows stderr; 'all' returns both and shows nothing. check: false returns on failure.
function run(cmd, args, { input, capture, env = {}, check = true, cwd } = {}) {
  const r = spawnSync(cmd, args, {
    input,
    cwd,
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
  cfg.AGENT_PG_LOGIN ||= toName(os.userInfo().username);
}

// Writes a file that only the user can read, as libpq requires of a password file.
function writePrivate(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function setConfig(values) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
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

// The address agents connect to.
function serverAddress() {
  if (!remote()) return { host: '127.0.0.1', port: cfg.AGENT_PG_PORT };
  const u = new URL(cfg.AGENT_PG_ADMIN_URL);
  return { host: u.hostname, port: u.port || '5432', sslmode: u.searchParams.get('sslmode') || 'require' };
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

// A folder or user name as a database or login name: lower case, other characters as _.
function toName(text) {
  let n = text.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!/^[a-z_]/.test(n)) n = `a_${n}`;
  return n.slice(0, 50);
}

const userDb = () => `user_${cfg.AGENT_PG_LOGIN}`;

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

// ---------------------------------------------------------------------------------------------------------------------
// Files outside HOME_DIR that agent-pg changes: libpq's service and password files. agent-pg keeps its lines in a
// marked block, leaves the rest of each file as it is, and saves a copy of a file the first time it changes it.

function backup(file) {
  const copy = `${file}.agent-pg-backup`;
  if (fs.existsSync(file) && !fs.existsSync(copy)) {
    fs.copyFileSync(file, copy);
    say(`saved a copy of ${file} as ${copy}`);
  }
}

function splitBlock(file) {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const b = text.indexOf(BEGIN), e = text.indexOf(END);
  if (b < 0 || e < b) return { outside: text, block: '' };
  return { outside: text.slice(0, b) + text.slice(e + END.length).replace(/^\n/, ''), block: text.slice(b + BEGIN.length, e) };
}

function writeBlock(file, block, isPrivate) {
  const { outside } = splitBlock(file);
  let text = outside;
  if (block.trim()) text = `${outside}${outside && !outside.endsWith('\n') ? '\n' : ''}${BEGIN}\n${block.trim()}\n${END}\n`;
  backup(file);
  if (isPrivate) writePrivate(file, text); else fs.writeFileSync(file, text);
}

// The services in agent-pg's block of the service file, as { name: { key: value } }.
function readServices() {
  const services = {};
  let current;
  for (const line of splitBlock(SERVICE_FILE).block.split('\n')) {
    const m = line.match(/^\[(.+)\]$/);
    if (m) services[current = m[1]] = {};
    else if (current && line.includes('=')) services[current][line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1);
  }
  return services;
}

function writeServices(services) {
  writeBlock(SERVICE_FILE, Object.entries(services)
    .map(([name, v]) => `[${name}]\n${Object.entries(v).map(([k, x]) => `${k}=${x}`).join('\n')}\n`).join('\n'));
}

function checkServiceFree(name) {
  const others = (splitBlock(SERVICE_FILE).outside.match(/^\[(.+)\]$/gm) || []).map((s) => s.slice(1, -1));
  if (others.includes(name)) die(`${SERVICE_FILE} already has a service named ${name} that agent-pg did not write; choose another --db`);
}

function setService(name, db) {
  const { host, port, sslmode } = serverAddress();
  const services = readServices();
  services[name] = { host, port, dbname: db, user: cfg.AGENT_PG_LOGIN, ...(sslmode ? { sslmode } : {}) };
  writeServices(services);
}

// The login's password, from agent-pg's block of the password file.
function storedPassword() {
  const { host, port } = serverAddress();
  const line = splitBlock(PASS_FILE).block.split('\n').find((l) => l.startsWith(`${host}:${port}:*:${cfg.AGENT_PG_LOGIN}:`));
  return line?.split(':').slice(4).join(':');
}

function storePassword(password) {
  const { host, port } = serverAddress();
  const lines = splitBlock(PASS_FILE).block.split('\n').filter((l) => l && !l.startsWith(`${host}:${port}:*:${cfg.AGENT_PG_LOGIN}:`));
  lines.push(`${host}:${port}:*:${cfg.AGENT_PG_LOGIN}:${password}`);
  writeBlock(PASS_FILE, lines.join('\n'), true);
}

function readLinks() { return fs.existsSync(LINKS) ? fs.readFileSync(LINKS, 'utf8').split('\n').filter(Boolean).map((l) => { const [dir, db] = l.split('\t'); return { dir, db }; }) : []; }
function writeLinks(links) { fs.writeFileSync(LINKS, links.map((l) => `${l.dir}\t${l.db}\n`).join('')); }

// The service for the current folder: PGSERVICE, else the database of the project folder that holds it, else the user
// database.
function serviceHere() {
  if (process.env.PGSERVICE) return process.env.PGSERVICE;
  const cwd = process.cwd();
  const project = readLinks().filter((l) => cwd === l.dir || cwd.startsWith(l.dir + path.sep))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  return project ? project.db : 'user';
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
// may act. A superuser stays one, so that DROP DATABASE ... WITH (FORCE) can end other sessions.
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

// Creates or updates the person's login. Variables: login, password (a SCRAM verifier).
const LOGIN_SQL = String.raw`SELECT format('CREATE ROLE %I LOGIN', :'login')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'login') \gexec
ALTER ROLE :"login" PASSWORD :'password';
ALTER ROLE :"login" SET statement_timeout = '2min';
ALTER ROLE :"login" SET idle_in_transaction_session_timeout = '5min';
`;

// Lets the login use a database. Variables: login, owner, db. In that database the login switches to the owner role at
// sign-on, so everything it creates belongs to the owner, and every session can change every object.
const GRANT_SQL = String.raw`GRANT :"owner" TO :"login";
ALTER ROLE :"login" IN DATABASE :"db" SET role = :'owner';
${AS_OWNER}
GRANT CONNECT ON DATABASE :"db" TO :"login";
RESET ROLE;
`;

const SKILL_MD = `---
name: agent-pg
description: You have PostgreSQL databases of your own, reached with psql - a user database that follows you across every project, and a database for the project you are working in, shared with the other agents working there. Use them whenever keeping, organizing, sharing or querying information would help, such as notes, learnings, state, findings, plans, task lists or data you collect.
---

# Your databases

You have PostgreSQL databases that belong to you. They hold only what you and other agents have put there. You own each one and its \`public\` schema, so you can create, change and drop tables, views, functions, schemas, indexes and triggers, and install trusted extensions such as \`pg_trgm\`, \`ltree\` and \`pgcrypto\`. How you organize them is up to you.

- **Your user database**, \`psql service=user\`, is reachable from anywhere, like user memory. Keep what is worth having in every project: what you learn about the person you work with, their preferences, and lessons that are not tied to one project.
- **The project database**, \`agent-pg psql\` run inside the project folder, belongs to the project you are working in. Every agent working on the project uses it, and other projects may share it. Keep the project's own state, findings, plans and task lists there. \`agent-pg psql\` passes its arguments to psql, so \`agent-pg psql -c "..."\` and \`agent-pg psql -f file.sql\` work. Outside a project folder it connects to your user database.

No passwords are needed. \`\\conninfo\` shows where you are connected, and \`agent-pg list\` shows every database and the projects that use them.

Some facts that are useful to know:

- **What is already there.** Earlier sessions may have left tables behind. \`\\dt+\`, \`\\dv\`, \`\\df\`, \`\\dn\` and \`\\d+ <name>\` show them, along with any comments written with \`COMMENT ON\`. \`\\dx\` lists the installed extensions.
- **What has run before.** The \`pg_stat_statements\` view, when installed, lists every distinct statement that sessions of the database have run, with its call count, rows and timings.
- **Other agents.** Several agents may use a database at the same time; \`pg_stat_activity\` shows the sessions. They share one login, so if you work alongside other agents, set \`PGAPPNAME\` to your own name (\`PGAPPNAME=reviewer agent-pg psql ...\`), and \`application_name\` then says which agent each session and change belongs to.
- **Limits.** \`\\drds\` shows the limits on your login. A statement that runs longer than \`statement_timeout\` is cancelled, and a session that stays idle inside an open transaction longer than \`idle_in_transaction_session_timeout\` is ended.
- **Changes are logged.** The server records every statement that changes tables or data, with the session that sent it, for the person who runs it.

## Managing databases

The \`agent-pg\` command manages these databases and the server they run on. \`agent-pg help\` lists its commands. These are the ones you are most likely to use:

- \`agent-pg status\` shows whether the server is running and who is connected, and \`agent-pg up\` starts it if it is not.
- \`agent-pg list\` shows every database on the server, with its size and the projects that use it.
- \`agent-pg snapshot <db>\` saves a database to a file, which is worth doing before a large change.
- \`agent-pg init <folder>\` gives a project folder its own database, and \`agent-pg init <folder> --db <db>\` points it at an existing one.
- \`agent-pg logs\` follows the server's log of changes.

\`agent-pg admin\` connects as the server's administrator, who can read and change every database. You do not need it for your own databases. \`restore\`, \`drop\` and \`destroy\` delete data for good, so ask the person running you before you run them.

If a database cannot be reached, or something here does not match what you find, tell the person running you rather than working around it.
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
      AGENT_PG_LOGIN: cfg.AGENT_PG_LOGIN,
    };
    if (opts.url) values.AGENT_PG_ADMIN_URL = opts.url;
    else values.AGENT_PG_ADMIN_PASSWORD = crypto.randomBytes(16).toString('hex');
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
  await confirm('Delete the server, every database in it and its connection settings for good?', 'deleted');
  compose(['down', '--volumes']);
  writeBlock(SERVICE_FILE, '');
  writeBlock(PASS_FILE, '', true);
  for (const f of [LINKS, CONFIG, COMPOSE_FILE]) fs.rmSync(f, { force: true });
  say('deleted; agent-pg init sets up the user database and projects again');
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
// Databases.

// The person's login, created the first time with a password kept in the password file.
function ensureLogin() {
  let password = storedPassword();
  if (!password) { password = crypto.randomBytes(16).toString('hex'); storePassword(password); }
  adminSql(LOGIN_SQL, { login: cfg.AGENT_PG_LOGIN, password: scram(password) });
}

// Creates database db if needed, lets the login use it, and names it service in the service file.
function provide(db, service) {
  ident(db, 'a database name');
  checkServiceFree(service);
  adminSql(CREATE_SQL, { db, owner: `${db}_owner` });
  if (adminQuery("select count(*) from pg_database where datname = :'db'", { db }) !== '1') die(`could not create database ${db}`);
  adminSql(GRANT_SQL, { login: cfg.AGENT_PG_LOGIN, owner: `${db}_owner`, db });
  setService(service, db);
}

// The user database, as service "user".
function initUser() {
  ensureLogin();
  provide(userDb(), 'user');
}

function cmdInit(folder, opts) {
  ensureUp();
  initUser();
  if (opts.user) {
    say(`user database ${userDb()} is ready: psql service=user reaches it from any folder`);
    return check('user');
  }
  const dir = path.resolve(folder || '.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`no such folder: ${dir}`);
  const links = readLinks();
  const db = opts.db || links.find((l) => l.dir === dir)?.db || toName(path.basename(dir));
  if (db === 'user' || db === userDb()) die('that is the user database; give the project another --db');
  provide(db, db);
  writeLinks([...links.filter((l) => l.dir !== dir), { dir, db }]);
  say(`${dir} now uses database ${db}: agent-pg psql in the folder, or psql service=${db} anywhere`);
  check(db, dir);
}

function check(service, cwd) {
  run('psql', ['-X', 'service=' + service, '-c', 'select current_database() as database, session_user as login, current_user as acts_as'],
    { check: false, cwd });
}

function cmdCreate(db) {
  if (!db) die('usage: agent-pg create <database>');
  ensureUp();
  ensureLogin();
  provide(db, db);
  say(`database ${db} is ready: psql service=${db}, or agent-pg init <folder> --db ${db} to make it a project's`);
}

function cmdList() {
  ensureUp();
  run('psql', ['-X', adminUrl(), '-c', `select d.datname as database,
      case when has_database_privilege(d.datname, 'CONNECT') then pg_size_pretty(pg_database_size(d.datname)) end as size
    from pg_database d join pg_roles o on o.oid = d.datdba where o.rolname = d.datname || '_owner' order by 1`]);
  const links = readLinks().sort((a, b) => a.dir.localeCompare(b.dir));
  console.log(`User database: ${userDb()}${readServices().user ? ' (psql service=user)' : ' (not set up: agent-pg init --user)'}`);
  if (links.length) {
    console.log('Projects:');
    for (const l of links) console.log(`  ${l.dir} -> ${l.db}`);
  }
}

async function cmdDrop(db) {
  if (!db) die('usage: agent-pg drop <database>');
  ident(db, 'a database name');
  ensureUp();
  await confirm(`Drop database ${db} and every table in it for good?`, 'dropped');
  adminSql(`${AS_OWNER}\nDROP DATABASE IF EXISTS :"db" WITH (FORCE);\nRESET ROLE;\nDROP ROLE IF EXISTS :"owner";\n`,
    { db, owner: `${db}_owner` });
  const services = readServices();
  for (const [name, s] of Object.entries(services)) if (s.dbname === db) delete services[name];
  writeServices(services);
  const links = readLinks();
  writeLinks(links.filter((l) => l.db !== db));
  const projects = links.filter((l) => l.db === db).map((l) => l.dir);
  say(`dropped database ${db}${projects.length ? ` and its projects: ${projects.join(', ')}` : ''}`);
}

function cmdPsql(args) {
  loadConfig();
  process.exit(run('psql', ['service=' + serviceHere(), ...args], { check: false }).status ?? 1);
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
login        ${cfg.AGENT_PG_LOGIN}
user db      ${userDb()}  (psql service=user)
config       ${CONFIG}  (set AGENT_PG_HOME to use another folder)
services     ${SERVICE_FILE}
passwords    ${PASS_FILE}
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

const USAGE = `agent-pg ${VERSION}: give AI agents PostgreSQL databases of their own

Set up (starts the server the first time):
  agent-pg init --user                 Your user database, reached from anywhere with psql service=user
  agent-pg init [folder] [--db NAME]   A project database, reached with agent-pg psql in the project. It is named
                                       after the folder unless --db names one; projects with the same --db share it

Databases:
  agent-pg list                        Databases, their sizes, and the projects set up
  agent-pg create <db>                 Create a database, reached with psql service=<db>
  agent-pg drop <db>                   Drop a database
  agent-pg snapshot <db>               Save a database to the snapshots folder
  agent-pg restore <db> <file>         Replace a database with a snapshot
  agent-pg psql [args]                 psql to the current project's database, or the user database
  agent-pg admin [db] [args]           psql as the administrator

Server:
  agent-pg up [--port N] [--image IMAGE] [--url ADMIN_URL]
      Start the server. The options apply to the first up only: --url uses a PostgreSQL server you already have,
      such as a managed one, instead of a container.
  agent-pg down | destroy | status | logs [lines]

Other:
  agent-pg skill                       Print instructions for an agent, to install as a skill or in AGENTS.md
  agent-pg config                      Show where agent-pg keeps its settings`;

// Splits arguments into positional ones and the --name options a command accepts; flags take no value.
function parse(args, names, flags = []) {
  const opts = {}, rest = [];
  for (let i = 0; i < args.length; i++) {
    const name = args[i].startsWith('--') ? args[i].slice(2) : null;
    if (name === null) { rest.push(args[i]); continue; }
    if (flags.includes(name)) { opts[name] = true; continue; }
    if (!names.includes(name)) die(`unknown option ${args[i]}`);
    if (args[i + 1] === undefined) die(`${args[i]} needs a value`);
    opts[name] = args[++i];
  }
  return { opts, rest };
}

async function main([command = 'help', ...args]) {
  switch (command) {
    case 'init': {
      const { opts, rest } = parse(args, ['db'], ['user']);
      if (rest.length > 1) die('init takes one folder');
      if (opts.user && (rest.length || opts.db)) die('init --user takes no folder or --db');
      return cmdInit(rest[0], opts);
    }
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
