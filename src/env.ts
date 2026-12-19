/**
 * The binary's configuration, read from an environment map. Pure: it takes the
 * map as an argument (the binary passes the process environment), so it is tested without
 * touching the real environment.
 *
 *   WA_DATABASE_URL       required: Postgres connection URL, read by `parseDatabaseUrl`
 *   WA_SCHEMA             schema of the tables (default `whatsapp`)
 *   WA_ACCOUNT            default account (a name such as `main`); `--account` overrides it
 *   WA_AUTH_DIR           session folder of THAT account, used as given (one folder per
 *                         account: point each account's process at its own); absolute path
 *   WA_MEDIA_DIR          root of the downloaded media; absolute path
 *   WA_SEARCH_CONFIG      Postgres text-search configuration (default `simple`)
 *   WA_SYNC_FULL_HISTORY  `true` asks WhatsApp for the full history (default `false`)
 *   WA_WHISPER_URL        base URL of a transcription server (slot A; see whisper-http-transcriber.ts);
 *                         http or https, without user:password
 *   WA_LOG_LEVEL          trace | debug | info | warn | error (default `warn`)
 */
import { isAbsolute } from 'node:path';
import type { ConnectionOptions } from 'node:tls';
import type { LogLevel } from './socket.ts';

export interface EnvConfig {
  database: DatabaseConnection;
  schema: string;
  account?: string;
  authDir?: string;
  mediaDir?: string;
  searchConfig: string;
  syncFullHistory: boolean;
  whisperUrl?: string;
  logLevel: LogLevel;
}

/** A missing or malformed variable: the message says which and what it expects. */
export class EnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvError';
  }
}

/** The same rule the core applies when queueing a send. */
const ACCOUNT = /^[a-z][a-z0-9_-]{0,31}$/;
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const LOG_LEVELS: readonly LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error'];
const BOOLEANS: Record<string, boolean> = { true: true, '1': true, yes: true, false: false, '0': false, no: false };

type Env = Readonly<Record<string, string | undefined>>;

function value(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw === undefined || raw === '' ? undefined : raw;
}

export function validateAccount(account: string, source = 'account'): string {
  if (!ACCOUNT.test(account)) {
    throw new EnvError(
      `${source} ${JSON.stringify(account)} is not a valid account name ` +
        '(lowercase letter first, then up to 31 lowercase letters, digits, "-" or "_")'
    );
  }
  return account;
}

function identifier(env: Env, name: string, fallback: string): string {
  const found = value(env, name) ?? fallback;
  if (!IDENTIFIER.test(found)) {
    throw new EnvError(`${name} must be a lowercase identifier (got ${JSON.stringify(found)})`);
  }
  return found;
}

function boolean(env: Env, name: string): boolean {
  const found = value(env, name)?.toLowerCase();
  if (found === undefined) {
    return false;
  }
  if (!Object.hasOwn(BOOLEANS, found)) {
    throw new EnvError(`${name} must be true or false (got ${JSON.stringify(found)})`);
  }
  return BOOLEANS[found]!;
}

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * A Postgres connection spelled out field by field, ready for
 * `knex({ client: 'pg', connection })` or `new pg.Client(...)`. `host` is a
 * hostname, an IP address or a socket directory; `port` is always set, so
 * neither PGHOST nor PGPORT can move the connection elsewhere. Without `user`
 * (or `password`), `pg` takes PGUSER (PGPASSWORD, ~/.pgpass) or the
 * operating-system user, as libpq does: they choose who connects, not where.
 */
export interface DatabaseConnection {
  host: string;
  port: number;
  database: string;
  user?: string;
  password?: string;
  ssl?: boolean | ConnectionOptions;
}

const POSTGRES_SCHEME = /^postgres(ql)?:\/\//i;
/** `scheme://` and the authority: `[user[:pass]@]host[:port]`. */
const AUTHORITY = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)/i;
/** A trailing dot (a fully qualified name) is allowed. */
const HOSTNAME = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*\.?$/i;
/** C0 and C1 controls: they would reach `pg`'s startup message, whose fields are separated by NUL. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
/** `new URL` drops a raw tab, LF or CR anywhere: refuse them, and any other blank, before it does. */
const RAW_BLANK_OR_CONTROL = /[\s\u0000-\u001f\u007f-\u009f]/;
const IPV6 = /^\[([0-9a-f:.]+)\]$/i;
const QUERY_PARAMETERS: ReadonlySet<string> = new Set(['host', 'sslmode']);
/**
 * Three modes, with a meaning fixed here: `pg` reads `prefer`, `require` and
 * `verify-ca` as `verify-full` and warns on stderr that this will change.
 */
const SSL_MODES: Readonly<Record<string, boolean | ConnectionOptions>> = {
  disable: false,
  'verify-full': true,
  'no-verify': { rejectUnauthorized: false }
};
const DEFAULT_PORT = 5432;

/** Percent-decoded, without control characters. */
function decoded(raw: string, what: string): string {
  let text: string;
  try {
    text = decodeURIComponent(raw);
  } catch {
    throw new EnvError(`has a malformed %-escape in the ${what}`);
  }
  if (CONTROL.test(text)) {
    throw new EnvError(`has a control character in the ${what}`);
  }
  return text;
}

/** The host of the URL, or the socket directory in `?host=`, which wins as it does in `pg`. */
function hostOf(url: URL, hostless: boolean): string {
  const sockets = url.searchParams.getAll('host');
  if (sockets.length > 1) {
    throw new EnvError('must not repeat ?host=');
  }
  const [socket] = sockets;
  if (socket !== undefined) {
    if (!socket.startsWith('/') || socket.trim() !== socket) {
      throw new EnvError('must give ?host= as an absolute socket directory (e.g. ?host=/run/postgresql)');
    }
    if (CONTROL.test(socket)) {
      throw new EnvError('has a control character in the socket directory');
    }
    return socket;
  }
  const ipv6 = IPV6.exec(url.hostname);
  if (ipv6 !== null) {
    return ipv6[1]!;
  }
  if (hostless) {
    throw new EnvError('must name a host (or a socket directory with ?host=)');
  }
  if (!HOSTNAME.test(url.hostname)) {
    throw new EnvError('has a host that is not a hostname or an IP address (a socket directory goes in ?host=)');
  }
  return url.hostname;
}

function databaseOf(url: URL): string {
  const database = decoded(url.pathname.replace(/^\//, ''), 'database');
  if (database === '') {
    throw new EnvError('must name a database (postgres://user:pass@host:5432/db)');
  }
  if (database.includes('/')) {
    throw new EnvError('must name a single database: the path has a "/" in it');
  }
  return database;
}

/**
 * A socket gets `ssl: false` whatever PGSSLMODE says: `pg` would send its
 * SSL request through the socket, which Postgres refuses there.
 */
function sslOf(url: URL, socket: boolean): Pick<DatabaseConnection, 'ssl'> {
  const modes = url.searchParams.getAll('sslmode');
  const [mode] = modes;
  if (modes.length > 1 || (mode !== undefined && !Object.hasOwn(SSL_MODES, mode))) {
    throw new EnvError(`must give one sslmode of ${Object.keys(SSL_MODES).join(', ')}`);
  }
  if (socket) {
    if (mode !== undefined && mode !== 'disable') {
      throw new EnvError('sslmode does not apply to a socket directory (only sslmode=disable, or none)');
    }
    return { ssl: false };
  }
  return mode === undefined ? {} : { ssl: SSL_MODES[mode]! };
}

function portOf(url: URL): number {
  if (url.port === '') {
    return DEFAULT_PORT;
  }
  // Above 65535, `new URL` has already refused it.
  const port = Number(url.port);
  if (port === 0) {
    throw new EnvError('must give a port from 1 to 65535');
  }
  return port;
}

/**
 * `new URL` refuses an empty host before a user or a port
 * (postgres://user@:5433/db?host=/socket/dir), which `pg` accepts: put a
 * stand-in host there, and say the host was empty.
 */
function withHost(raw: string): { text: string; hostless: boolean } {
  const [whole, scheme, authority] = AUTHORITY.exec(raw)!;
  const at = authority!.lastIndexOf('@');
  const hostPort = authority!.slice(at + 1);
  if (hostPort !== '' && !hostPort.startsWith(':')) {
    return { text: raw, hostless: false };
  }
  return { text: `${scheme}${authority!.slice(0, at + 1)}stand-in${hostPort}${raw.slice(whole.length)}`, hostless: true };
}

function connectionOf(raw: string): DatabaseConnection {
  if (!POSTGRES_SCHEME.test(raw)) {
    throw new EnvError('must start with postgres:// or postgresql://');
  }
  if (raw.includes('#')) {
    throw new EnvError('must not have a fragment (#); encode a "#" in the password as %23');
  }
  if (RAW_BLANK_OR_CONTROL.test(raw)) {
    throw new EnvError('must not contain blanks or control characters (encode a space as %20)');
  }
  const { text, hostless } = withHost(raw);
  // Before `new URL`, which resolves `/x/../db` (or `/x/%2e%2e/db`) to `/db`.
  const afterAuthority = text.slice(AUTHORITY.exec(text)![0].length);
  const queryAt = afterAuthority.indexOf('?');
  const path = queryAt === -1 ? afterAuthority : afterAuthority.slice(0, queryAt);
  const query = queryAt === -1 ? '' : afterAuthority.slice(queryAt + 1);
  // An "@" past the authority: a "/" in the user or password ended it early.
  if (afterAuthority.includes('@')) {
    throw new EnvError('has an "@" after the host: write a "/" in the user or password as %2F (and an "@" in the database as %40)');
  }
  if ((path.match(/\//g) ?? []).length > 1) {
    throw new EnvError('must name a single database: the path has more than one "/"');
  }
  // URLSearchParams reads "+" as a space; libpq does not.
  if (query.includes('+')) {
    throw new EnvError('must not have a "+" in the query: write %2B (or %20 for a space)');
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EnvError('is not a valid URL');
  }
  const unknown = [...new Set(url.searchParams.keys())].filter(key => !QUERY_PARAMETERS.has(key));
  if (unknown.length > 0) {
    throw new EnvError(`does not take the parameter(s) ${unknown.map(key => JSON.stringify(key)).join(', ')} (only host and sslmode)`);
  }
  const user = decoded(url.username, 'user');
  const password = decoded(url.password, 'password');
  const host = hostOf(url, hostless);
  return {
    host,
    port: portOf(url),
    database: databaseOf(url),
    ...(user === '' ? {} : { user }),
    ...(password === '' ? {} : { password }),
    ...sslOf(url, host.startsWith('/'))
  };
}

/**
 * Reads a Postgres URL into the connection `pg` will use, once: knex and `pg`
 * get the object, never the string, so no other parser (knex's own falls back
 * to SQLite for a URL it cannot read, and `pg` then to localhost) can read it
 * differently. Accepted: `postgres://` or `postgresql://`, a host (an IPv6
 * address in brackets) or one absolute socket directory in `?host=` (which
 * wins over the host, as in `pg`, and allows `postgres://user@/db?host=/dir`),
 * an optional port (1 to 65535, default 5432), one database (a single path
 * segment), and `sslmode` (`disable`, `verify-full` or `no-verify`; with a
 * socket, only `disable`). Any other query parameter is refused rather than
 * ignored, and so are a raw blank or control character anywhere, a `+` in the
 * query, and a control character in the decoded user, password, database or
 * socket directory. The messages never repeat the
 * value: it may carry a password.
 */
export function parseDatabaseUrl(raw: string, name = 'the database URL'): DatabaseConnection {
  try {
    return connectionOf(raw.trim());
  } catch (err) {
    throw err instanceof EnvError
      ? new EnvError(`${name} ${err.message}; the value is not shown because it may contain a password`)
      : err;
  }
}

function databaseConnection(env: Env): DatabaseConnection {
  const found = value(env, 'WA_DATABASE_URL');
  if (found === undefined) {
    throw new EnvError('WA_DATABASE_URL is required (a Postgres URL, e.g. postgres://user:pass@host:5432/db)');
  }
  return parseDatabaseUrl(found, 'WA_DATABASE_URL');
}

function absolutePath(env: Env, name: string): string | undefined {
  const found = value(env, name);
  if (found !== undefined && !isAbsolute(found)) {
    throw new EnvError(`${name} must be an absolute path (got ${JSON.stringify(found)})`);
  }
  return found;
}

function whisperUrl(env: Env): string | undefined {
  const found = value(env, 'WA_WHISPER_URL');
  if (found === undefined) {
    return undefined;
  }
  const url = parseUrl(found);
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new EnvError('WA_WHISPER_URL must be an http:// or https:// URL (the value is not shown)');
  }
  if (url.username !== '' || url.password !== '') {
    throw new EnvError('WA_WHISPER_URL must not contain user:password (the value is not shown)');
  }
  return found;
}

function logLevel(env: Env): LogLevel {
  const found = value(env, 'WA_LOG_LEVEL') ?? 'warn';
  if (!(LOG_LEVELS as readonly string[]).includes(found)) {
    throw new EnvError(`WA_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')} (got ${JSON.stringify(found)})`);
  }
  return found as LogLevel;
}

export function configFromEnv(env: Env): EnvConfig {
  const account = value(env, 'WA_ACCOUNT');
  return {
    database: databaseConnection(env),
    schema: identifier(env, 'WA_SCHEMA', 'whatsapp'),
    account: account === undefined ? undefined : validateAccount(account, 'WA_ACCOUNT'),
    authDir: absolutePath(env, 'WA_AUTH_DIR'),
    mediaDir: absolutePath(env, 'WA_MEDIA_DIR'),
    searchConfig: identifier(env, 'WA_SEARCH_CONFIG', 'simple'),
    syncFullHistory: boolean(env, 'WA_SYNC_FULL_HISTORY'),
    whisperUrl: whisperUrl(env),
    logLevel: logLevel(env)
  };
}

/** A setting a command cannot run without. */
export function required<K extends 'account' | 'authDir' | 'mediaDir'>(
  config: EnvConfig,
  key: K,
  command: string
): string {
  const found = config[key];
  if (found === undefined) {
    const variable = { account: 'WA_ACCOUNT (or --account)', authDir: 'WA_AUTH_DIR', mediaDir: 'WA_MEDIA_DIR' }[key];
    throw new EnvError(`${command} needs ${variable}`);
  }
  return found;
}
