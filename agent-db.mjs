#!/usr/bin/env node
// agent-db: give AI agents databases of their own, in PostgreSQL or SQLite, for any agent that can run a shell command.
//
// There are two kinds of database:
//   - the user database, which every project can reach, like user memory;
//   - a database per project, which every agent working on the project shares, and which several projects can share.
// Each database picks its engine. A PostgreSQL database lives on one small server per user, in Docker or Podman (or a
// server you already have); a SQLite database is a file in the data folder. `agent-db sql` opens the right client for
// the current folder's database, psql or sqlite3, and passes every argument through to it.
// Needs Node 18 or later, plus psql for PostgreSQL or sqlite3 for SQLite, and has no npm dependencies.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const VERSION = '0.5.0';
const ENGINES = ['postgres', 'sqlite'];
const DEFAULT_PORT = '54340';
const DEFAULT_IMAGE = 'docker.io/library/postgres:18-alpine';
const PROJECT = 'agent-db';

const HOME_DIR = process.env.AGENT_DB_HOME ||
  path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'agent-db');
const DATA_DIR = process.env.AGENT_DB_DATA ||
  path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'agent-db');
const CONFIG = path.join(HOME_DIR, 'config');
const DATABASES = path.join(HOME_DIR, 'databases');
const LINKS = path.join(HOME_DIR, 'links');
const COMPOSE_FILE = path.join(HOME_DIR, 'compose.yaml');
const SNAPSHOTS = path.join(HOME_DIR, 'snapshots');
// libpq's own files, so that psql finds the PostgreSQL services from any folder and any program.
const SERVICE_FILE = process.env.PGSERVICEFILE || path.join(os.homedir(), '.pg_service.conf');
const PASS_FILE = process.env.PGPASSFILE || path.join(os.homedir(), '.pgpass');
const BEGIN = '# >>> agent-db: managed by agent-db, edits are replaced >>>';
const END = '# <<< agent-db <<<';
// The agent instructions live in skills/agent-db/SKILL.md, where `npx skills add` finds them.
const SKILL_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'skills', 'agent-db', 'SKILL.md');
// How long sqlite3 waits for another session's write lock before it gives up, in milliseconds.
const SQLITE_TIMEOUT = '5000';

function die(message) { console.error(`agent-db: ${message}`); process.exit(1); }
function say(message) { console.error(`agent-db: ${message}`); }

const INSTALL_HINTS = {
  psql: 'psql is not installed. On macOS: brew install libpq && brew link --force libpq. On Debian or Ubuntu: apt install postgresql-client.',
  pg_dump: 'pg_dump is not installed; it comes with psql.',
  pg_restore: 'pg_restore is not installed; it comes with psql.',
  sqlite3: 'sqlite3 is not installed. On macOS it comes with the system. On Debian or Ubuntu: apt install sqlite3.',
};

// Runs a program. By default its output goes to the terminal and a failure ends agent-db with the program's status.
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
  for (const [k, v] of Object.entries(process.env)) if (k.startsWith('AGENT_DB_') && v) cfg[k] = v;
  cfg.AGENT_DB_PORT ||= DEFAULT_PORT;
  cfg.AGENT_DB_IMAGE ||= DEFAULT_IMAGE;
  cfg.AGENT_DB_LOGIN ||= toName(os.userInfo().username);
  cfg.AGENT_DB_ENGINE ||= 'postgres';
  if (!ENGINES.includes(cfg.AGENT_DB_ENGINE)) die(`AGENT_DB_ENGINE must be one of: ${ENGINES.join(', ')}`);
}

// Writes a file that only the user can read, as libpq requires of a password file.
function writePrivate(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function ensureHome() { fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 }); }

function setConfig(values) {
  ensureHome();
  writePrivate(CONFIG, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(''));
}

const remote = () => Boolean(cfg.AGENT_DB_ADMIN_URL);

// The administrator's URL, to database db (default: the server's postgres database, or the one in AGENT_DB_ADMIN_URL).
function adminUrl(db) {
  if (remote()) {
    if (!db) return cfg.AGENT_DB_ADMIN_URL;
    const u = new URL(cfg.AGENT_DB_ADMIN_URL);
    u.pathname = `/${db}`;
    return u.toString();
  }
  if (!cfg.AGENT_DB_ADMIN_PASSWORD) die('no PostgreSQL server yet: run agent-db up');
  return `postgresql://postgres:${cfg.AGENT_DB_ADMIN_PASSWORD}@127.0.0.1:${cfg.AGENT_DB_PORT}/${db || 'postgres'}`;
}

// The address agents connect to.
function serverAddress() {
  if (!remote()) return { host: '127.0.0.1', port: cfg.AGENT_DB_PORT };
  const u = new URL(cfg.AGENT_DB_ADMIN_URL);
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
  return fs.existsSync(CONFIG) &&
    run('psql', ['-X', '-q', '-c', 'select 1', adminUrl()], { capture: 'all', check: false }).status === 0;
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

const userDb = () => `user_${cfg.AGENT_DB_LOGIN}`;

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
// The registry: HOME_DIR/databases lists each database with its engine, and HOME_DIR/links lists each project folder
// with its database.

function readTable(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t')) : [];
}

function writeTable(file, rows) {
  ensureHome();
  fs.writeFileSync(file, rows.map((r) => `${r.join('\t')}\n`).join(''));
}

function readDbs() { return Object.fromEntries(readTable(DATABASES)); }
function writeDbs(dbs) { writeTable(DATABASES, Object.entries(dbs).sort()); }
function readLinks() { return readTable(LINKS).map(([dir, db]) => ({ dir, db })); }
function writeLinks(links) { writeTable(LINKS, links.map((l) => [l.dir, l.db])); }

// The engine of database db: the one it already has, else the one asked for, else the default.
function engineFor(db, requested) {
  if (requested && !ENGINES.includes(requested)) die(`--engine must be one of: ${ENGINES.join(', ')}`);
  const current = readDbs()[db];
  if (current && requested && requested !== current) die(`database ${db} already exists as a ${current} database`);
  return current || requested || cfg.AGENT_DB_ENGINE;
}

function engineOf(db) {
  const engine = readDbs()[db];
  if (!engine) die(`agent-db has no database named ${db}; agent-db list shows the databases`);
  return engine;
}

const sqliteFile = (db) => path.join(DATA_DIR, `${db}.db`);
const shortPath = (p) => (p.startsWith(os.homedir() + path.sep) ? `~${p.slice(os.homedir().length)}` : p);

// The command that opens database db in its engine's own client.
function client(db) {
  if (engineOf(db) === 'sqlite') return { cmd: 'sqlite3', args: ['-cmd', `.timeout ${SQLITE_TIMEOUT}`, sqliteFile(db)] };
  return { cmd: 'psql', args: [`service=${db === userDb() ? 'user' : db}`] };
}

function nativeCommand(db) {
  return engineOf(db) === 'sqlite' ? `sqlite3 ${shortPath(sqliteFile(db))}` : `psql service=${db === userDb() ? 'user' : db}`;
}

// The database for the current folder: AGENT_DB, else the database of the project folder that holds it, else the user
// database.
function dbHere() {
  if (process.env.AGENT_DB) return process.env.AGENT_DB;
  const cwd = process.cwd();
  const project = readLinks().filter((l) => cwd === l.dir || cwd.startsWith(l.dir + path.sep))
    .sort((a, b) => b.dir.length - a.dir.length)[0];
  return project ? project.db : userDb();
}

// ---------------------------------------------------------------------------------------------------------------------
// Files outside HOME_DIR that agent-db changes: libpq's service and password files, for PostgreSQL databases. agent-db
// keeps its lines in a marked block, leaves the rest of each file as it is, and saves a copy of a file the first time it
// changes it.

function backup(file) {
  const copy = `${file}.agent-db-backup`;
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
  if (!fs.existsSync(file) && !block.trim()) return;
  backup(file);
  if (isPrivate) writePrivate(file, text); else fs.writeFileSync(file, text);
}

// The services in agent-db's block of the service file, as { name: { key: value } }.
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
  if (others.includes(name)) die(`${SERVICE_FILE} already has a service named ${name} that agent-db did not write; choose another --db`);
}

function setService(name, db) {
  const { host, port, sslmode } = serverAddress();
  const services = readServices();
  services[name] = { host, port, dbname: db, user: cfg.AGENT_DB_LOGIN, ...(sslmode ? { sslmode } : {}) };
  writeServices(services);
}

// The login's password, from agent-db's block of the password file.
function storedPassword() {
  const { host, port } = serverAddress();
  const line = splitBlock(PASS_FILE).block.split('\n').find((l) => l.startsWith(`${host}:${port}:*:${cfg.AGENT_DB_LOGIN}:`));
  return line?.split(':').slice(4).join(':');
}

function storePassword(password) {
  const { host, port } = serverAddress();
  const lines = splitBlock(PASS_FILE).block.split('\n').filter((l) => l && !l.startsWith(`${host}:${port}:*:${cfg.AGENT_DB_LOGIN}:`));
  lines.push(`${host}:${port}:*:${cfg.AGENT_DB_LOGIN}:${password}`);
  writeBlock(PASS_FILE, lines.join('\n'), true);
}

// ---------------------------------------------------------------------------------------------------------------------
// Embedded files.

const COMPOSE_YAML = `# Written by agent-db up; edits are replaced on the next up. Change settings in agent-db itself.
# One small PostgreSQL 18 server, tuned for many short statements from many sessions within about 1 GB of memory.
services:
  postgres:
    image: \${AGENT_DB_IMAGE}
    environment:
      POSTGRES_PASSWORD: \${AGENT_DB_ADMIN_PASSWORD}
      POSTGRES_INITDB_ARGS: "--data-checksums"
    ports:
      - "127.0.0.1:\${AGENT_DB_PORT}:5432"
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
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-db: could not install pg_stat_statements: %', SQLERRM; END $$;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN CREATE EXTENSION IF NOT EXISTS vector; END IF;
  EXCEPTION WHEN others THEN RAISE WARNING 'agent-db: could not install vector: %', SQLERRM; END $$;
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


// ---------------------------------------------------------------------------------------------------------------------
// The PostgreSQL server.

function compose(args, opts) {
  let engine = cfg.AGENT_DB_CONTAINER;
  if (!engine) {
    if (exists('docker')) engine = 'docker';
    else if (exists('podman')) engine = 'podman';
    else die('neither docker nor podman is installed; use --engine sqlite, or a PostgreSQL server you have with agent-db up --url');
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
      AGENT_DB_PORT: opts.port || cfg.AGENT_DB_PORT,
      // The image is fixed for the life of the data: Alpine and Debian images sort text differently, which breaks indexes.
      AGENT_DB_IMAGE: opts.image || cfg.AGENT_DB_IMAGE,
      AGENT_DB_LOGIN: cfg.AGENT_DB_LOGIN,
    };
    if (opts.url) values.AGENT_DB_ADMIN_URL = opts.url;
    else values.AGENT_DB_ADMIN_PASSWORD = crypto.randomBytes(16).toString('hex');
    setConfig(values);
    say(`wrote ${CONFIG}`);
  } else if (opts.url || opts.port || opts.image) {
    die(`the server is already configured in ${CONFIG}: --url, --port and --image apply only to the first up`);
  }
  loadConfig();
  if (remote()) {
    if (!serverReady()) die('cannot connect to the server in AGENT_DB_ADMIN_URL as the administrator');
    say(`using the PostgreSQL server at ${hostOf(cfg.AGENT_DB_ADMIN_URL)}`);
    return;
  }
  fs.writeFileSync(COMPOSE_FILE, COMPOSE_YAML);
  const r = compose(['up', '-d', '--wait', '--quiet-pull'], { capture: 'all', check: false });
  if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); process.exit(r.status ?? 1); }
  say(`PostgreSQL server running on 127.0.0.1:${cfg.AGENT_DB_PORT} (PostgreSQL ${adminQuery('show server_version')})`);
}

function ensureUp() {
  if (serverReady()) return;
  if (remote()) die('cannot connect to the server in AGENT_DB_ADMIN_URL as the administrator');
  cmdUp({});
  loadConfig();
}

function cmdDown() {
  notContainer("this server is not a container of agent-db's");
  compose(['down']);
  say('stopped; the data is kept, and agent-db up starts it again');
}

async function cmdDestroy() {
  notContainer("this server is not a container of agent-db's: drop databases with agent-db drop");
  if (!fs.existsSync(CONFIG)) die('there is no PostgreSQL server to delete');
  await confirm('Delete the PostgreSQL server and every PostgreSQL database in it for good?', 'deleted');
  compose(['down', '--volumes']);
  writeBlock(SERVICE_FILE, '');
  writeBlock(PASS_FILE, '', true);
  const dbs = readDbs();
  const gone = Object.keys(dbs).filter((db) => dbs[db] === 'postgres');
  for (const db of gone) delete dbs[db];
  writeDbs(dbs);
  writeLinks(readLinks().filter((l) => !gone.includes(l.db)));
  for (const f of [CONFIG, COMPOSE_FILE]) fs.rmSync(f, { force: true });
  say('deleted the PostgreSQL server; SQLite databases are kept');
}

function cmdLogs(lines = '50') {
  notContainer("the server's logs are in your provider's console");
  compose(['exec', 'postgres', 'sh', '-c', 'tail -n "$1" -F "$(ls -t "$PGDATA"/log/*.json | head -1)"', 'sh', lines]);
}

function cmdStatus() {
  if (!fs.existsSync(CONFIG)) { say('no PostgreSQL server yet; agent-db up or agent-db init starts one when it is needed'); return; }
  if (remote()) say(`server: ${hostOf(cfg.AGENT_DB_ADMIN_URL)} (not a container)`);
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

// The person's PostgreSQL login, created the first time with a password kept in the password file.
function ensureLogin() {
  let password = storedPassword();
  if (!password) { password = crypto.randomBytes(16).toString('hex'); storePassword(password); }
  adminSql(LOGIN_SQL, { login: cfg.AGENT_DB_LOGIN, password: scram(password) });
}

// Creates database db in its engine if needed and records it. A PostgreSQL database gets a service in the service
// file, named "user" for the user database and after the database otherwise. A SQLite database uses write-ahead
// logging, so that readers do not wait for a writer.
function provide(db, engine) {
  ident(db, 'a database name');
  if (engine === 'postgres') {
    const service = db === userDb() ? 'user' : db;
    checkServiceFree(service);
    ensureUp();
    ensureLogin();
    adminSql(CREATE_SQL, { db, owner: `${db}_owner` });
    if (adminQuery("select count(*) from pg_database where datname = :'db'", { db }) !== '1') die(`could not create database ${db}`);
    adminSql(GRANT_SQL, { login: cfg.AGENT_DB_LOGIN, owner: `${db}_owner`, db });
    setService(service, db);
  } else {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    run('sqlite3', [sqliteFile(db), 'pragma journal_mode = wal;'], { capture: 'out' });
  }
  writeDbs({ ...readDbs(), [db]: engine });
}

// Connects once, to show that the database works and where agents reach it.
function check(db, cwd) {
  const { cmd, args } = client(db);
  const query = engineOf(db) === 'sqlite'
    ? "select 'sqlite' as engine, sqlite_version() as version;"
    : 'select current_database() as database, session_user as login, current_user as acts_as';
  run(cmd, engineOf(db) === 'sqlite' ? [...args, '-header', '-column', query] : ['-X', ...args, '-c', query], { check: false, cwd });
}

function cmdInit(folder, opts) {
  const user = userDb();
  provide(user, engineFor(user, opts.user ? opts.engine : undefined));
  if (opts.user) {
    say(`user database ${user} (${engineOf(user)}) is ready: agent-db sql --user reaches it from any folder`);
    return check(user);
  }
  const dir = path.resolve(folder || '.');
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) die(`no such folder: ${dir}`);
  const links = readLinks();
  const db = opts.db || links.find((l) => l.dir === dir)?.db || toName(path.basename(dir));
  if (db === 'user' || db === user) die('that is the user database; give the project another --db');
  provide(db, engineFor(db, opts.engine));
  writeLinks([...links.filter((l) => l.dir !== dir), { dir, db }]);
  say(`${dir} now uses ${engineOf(db)} database ${db}: agent-db sql in the folder`);
  check(db, dir);
}

function cmdCreate(db, opts) {
  if (!db) die('usage: agent-db create <database> [--engine postgres|sqlite]');
  provide(db, engineFor(db, opts.engine));
  say(`${engineOf(db)} database ${db} is ready: agent-db sql --db ${db}, or agent-db init <folder> --db ${db} to make it a project's`);
}

function humanSize(bytes) {
  const units = ['B', 'kB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) { bytes /= 1024; i++; }
  return `${bytes < 10 && i ? bytes.toFixed(1) : Math.round(bytes)} ${units[i]}`;
}

function cmdList() {
  const dbs = readDbs();
  const names = Object.keys(dbs);
  if (!names.length) { say('no databases yet: agent-db init --user, or agent-db init <folder>'); return; }
  const sizes = {};
  for (const db of names.filter((n) => dbs[n] === 'sqlite')) {
    sizes[db] = humanSize(['', '-wal'].reduce((sum, s) => sum + (fs.existsSync(sqliteFile(db) + s) ? fs.statSync(sqliteFile(db) + s).size : 0), 0));
  }
  const pg = names.filter((n) => dbs[n] === 'postgres');
  if (pg.length && serverReady()) {
    for (const line of adminQuery(`select datname, pg_database_size(datname) from pg_database
        where has_database_privilege(datname, 'CONNECT') and datname = any(string_to_array(:'names', ','))`, { names: pg.join(',') }).split('\n')) {
      const [db, size] = line.split('|');
      if (db) sizes[db] = humanSize(Number(size));
    }
  }
  const rows = [['database', 'engine', 'size', 'native client'],
    ...names.map((db) => [db, dbs[db], sizes[db] || '-', nativeCommand(db)])];
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  for (const [i, r] of rows.entries()) {
    console.log(r.map((x, c) => x.padEnd(widths[c])).join('  ').trimEnd());
    if (i === 0) console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  }
  const links = readLinks().sort((a, b) => a.dir.localeCompare(b.dir));
  console.log(`\nUser database: ${userDb()}${dbs[userDb()] ? '' : ' (not set up: agent-db init --user)'}`);
  if (links.length) {
    console.log('Projects:');
    for (const l of links) console.log(`  ${shortPath(l.dir)} -> ${l.db}`);
  }
}

async function cmdDrop(db) {
  if (!db) die('usage: agent-db drop <database>');
  const engine = engineOf(db);
  await confirm(`Drop ${engine} database ${db} and everything in it for good?`, 'dropped');
  if (engine === 'postgres') {
    ensureUp();
    adminSql(`${AS_OWNER}\nDROP DATABASE IF EXISTS :"db" WITH (FORCE);\nRESET ROLE;\nDROP ROLE IF EXISTS :"owner";\n`,
      { db, owner: `${db}_owner` });
    const services = readServices();
    for (const [name, s] of Object.entries(services)) if (s.dbname === db) delete services[name];
    writeServices(services);
  } else {
    for (const s of ['', '-wal', '-shm']) fs.rmSync(sqliteFile(db) + s, { force: true });
  }
  const dbs = readDbs();
  delete dbs[db];
  writeDbs(dbs);
  const links = readLinks();
  writeLinks(links.filter((l) => l.db !== db));
  const projects = links.filter((l) => l.db === db).map((l) => shortPath(l.dir));
  say(`dropped database ${db}${projects.length ? ` and its projects: ${projects.join(', ')}` : ''}`);
}

// Opens the current folder's database, or the one --user or --db names, in its engine's client. Every other argument
// goes to that client unchanged.
function cmdSql(args) {
  let db;
  while (args[0] === '--user' || args[0] === '--db') {
    if (args.shift() === '--user') db = userDb();
    else if (!(db = args.shift())) die('--db needs a value');
  }
  db ||= dbHere();
  const { cmd, args: base } = client(db);
  if (cmd === 'psql') ensureUp();
  process.exit(run(cmd, [...base, ...args], { check: false }).status ?? 1);
}

function cmdWhich(args) {
  const db = args[0] === '--user' ? userDb() : args[0] === '--db' ? args[1] : dbHere();
  if (!db) die('--db needs a value');
  console.log(nativeCommand(db));
}

function cmdAdmin(args) {
  const db = args[0] && !args[0].startsWith('-') ? args.shift() : undefined;
  process.exit(run('psql', [adminUrl(db), ...args], { check: false }).status ?? 1);
}

function timestamp() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function cmdSnapshot(db) {
  if (!db) die('usage: agent-db snapshot <database>');
  const engine = engineOf(db);
  fs.mkdirSync(SNAPSHOTS, { recursive: true });
  if (engine === 'postgres') {
    needSuperuser('snapshot');
    const file = path.join(SNAPSHOTS, `${db}-${timestamp()}.dump`);
    run('pg_dump', ['-Fc', '-d', adminUrl(db), '-f', file]);
    console.log(file);
  } else {
    // .backup copies a consistent image of the database, even while other sessions write to it.
    const file = path.join(SNAPSHOTS, `${db}-${timestamp()}.db`);
    run('sqlite3', ['-cmd', `.timeout ${SQLITE_TIMEOUT}`, sqliteFile(db), `.backup '${file}'`]);
    console.log(file);
  }
}

async function cmdRestore(db, file) {
  if (!db || !file || !fs.existsSync(file)) die('usage: agent-db restore <database> <snapshot file>');
  const engine = engineOf(db);
  if (engine === 'postgres') needSuperuser('restore');
  await confirm(`Replace ${engine} database ${db} with ${file}?`, 'restored');
  if (engine === 'postgres') {
    // Drop the database and create it again from the snapshot, so that objects made after the snapshot go too. The
    // snapshot carries the database's owner, grants, login settings and extensions.
    adminSql('DROP DATABASE IF EXISTS :"db" WITH (FORCE);', { db });
    run('pg_restore', ['--create', '--exit-on-error', '-d', adminUrl(), file]);
  } else {
    // .restore replaces every page of the database with the snapshot's, under the database's own locks.
    run('sqlite3', ['-cmd', `.timeout ${SQLITE_TIMEOUT}`, sqliteFile(db), `.restore '${file}'`]);
  }
  say(`restored ${db} from ${file}`);
}

function cmdConfig() {
  console.log(`agent-db ${VERSION}
default      ${cfg.AGENT_DB_ENGINE}  (set AGENT_DB_ENGINE to change it)
user db      ${userDb()}
settings     ${HOME_DIR}  (set AGENT_DB_HOME to use another folder)
sqlite files ${DATA_DIR}  (set AGENT_DB_DATA to use another folder)
pg services  ${SERVICE_FILE}
pg passwords ${PASS_FILE}
snapshots    ${SNAPSHOTS}
pg server    ${!fs.existsSync(CONFIG) ? 'not started yet' : remote() ? 'an existing server, from AGENT_DB_ADMIN_URL' : `a container on 127.0.0.1:${cfg.AGENT_DB_PORT}, image ${cfg.AGENT_DB_IMAGE}`}`);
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

const USAGE = `agent-db ${VERSION}: give AI agents databases of their own, in PostgreSQL or SQLite

Set up (--engine postgres|sqlite picks a new database's engine; the default is postgres, or AGENT_DB_ENGINE):
  agent-db init --user [--engine E]             Your user database, reachable from every project
  agent-db init [folder] [--db NAME] [--engine E]
                                                A project database, named after the folder unless --db names one;
                                                projects with the same --db share it

Use:
  agent-db sql [--user | --db NAME] [args]      Open the current project's database (or the user database outside a
                                                project) in psql or sqlite3; every other argument goes to that client
  agent-db which [--user | --db NAME]           Print the native psql or sqlite3 command for the same database

Databases:
  agent-db list                                 Databases, their engines, sizes and projects
  agent-db create <db> [--engine E]             Create a database without a project
  agent-db drop <db>                            Drop a database
  agent-db snapshot <db>                        Save a database to the snapshots folder
  agent-db restore <db> <file>                  Replace a database with a snapshot

PostgreSQL server (started automatically when a PostgreSQL database needs it):
  agent-db up [--port N] [--image IMAGE] [--url ADMIN_URL]
      The options apply to the first up only: --url uses a PostgreSQL server you already have, such as a managed one,
      instead of a container.
  agent-db down | destroy | status | logs [lines] | admin [db] [args]

Other:
  agent-db skill                                Print the agent instructions, to install as a skill or in AGENTS.md
  agent-db config                               Show where agent-db keeps its files`;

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
  loadConfig();
  switch (command) {
    case 'init': {
      const { opts, rest } = parse(args, ['db', 'engine'], ['user']);
      if (rest.length > 1) die('init takes one folder');
      if (opts.user && (rest.length || opts.db)) die('init --user takes no folder or --db');
      return cmdInit(rest[0], opts);
    }
    case 'sql': return cmdSql(args);
    case 'which': return cmdWhich(args);
    case 'list': case 'ls': return cmdList();
    case 'create': { const { opts, rest } = parse(args, ['engine']); return cmdCreate(rest[0], opts); }
    case 'drop': return cmdDrop(args[0]);
    case 'snapshot': return cmdSnapshot(args[0]);
    case 'restore': return cmdRestore(args[0], args[1]);
    case 'admin': return cmdAdmin(args);
    case 'up': { const { opts, rest } = parse(args, ['url', 'port', 'image']); if (rest.length) die(`up: unexpected ${rest[0]}`); return cmdUp(opts); }
    case 'down': return cmdDown();
    case 'destroy': return cmdDestroy();
    case 'status': return cmdStatus();
    case 'logs': return cmdLogs(args[0]);
    case 'skill': return process.stdout.write(fs.readFileSync(SKILL_FILE, 'utf8'));
    case 'config': return cmdConfig();
    case 'version': case '--version': return console.log(`agent-db ${VERSION}`);
    case 'help': case '-h': case '--help': return console.log(USAGE);
    default: console.error(USAGE); process.exit(2);
  }
}

await main(process.argv.slice(2));
