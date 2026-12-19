import knex from 'knex';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configFromEnv, EnvError, parseDatabaseUrl, required } from './env.ts';

const URL = 'postgres://user:pass@db.example:5432/archive';
const DATABASE = { host: 'db.example', port: 5432, database: 'archive', user: 'user', password: 'pass' };

describe('configFromEnv', () => {
  it('applies the defaults when only the database URL is set', () => {
    expect(configFromEnv({ WA_DATABASE_URL: URL })).toEqual({
      database: DATABASE,
      schema: 'whatsapp',
      searchConfig: 'simple',
      syncFullHistory: false,
      logLevel: 'warn'
    });
  });

  it('reads every variable, treating blank ones as unset', () => {
    expect(
      configFromEnv({
        WA_DATABASE_URL: URL,
        WA_SCHEMA: 'archive',
        WA_ACCOUNT: 'main',
        WA_AUTH_DIR: '/var/lib/wa/auth/main',
        WA_MEDIA_DIR: '/var/lib/wa/media',
        WA_SEARCH_CONFIG: 'english',
        WA_SYNC_FULL_HISTORY: 'TRUE',
        WA_WHISPER_URL: 'http://127.0.0.1:8787',
        WA_LOG_LEVEL: 'info'
      })
    ).toEqual({
      database: DATABASE,
      schema: 'archive',
      account: 'main',
      authDir: '/var/lib/wa/auth/main',
      mediaDir: '/var/lib/wa/media',
      searchConfig: 'english',
      syncFullHistory: true,
      whisperUrl: 'http://127.0.0.1:8787',
      logLevel: 'info'
    });
    expect(configFromEnv({ WA_DATABASE_URL: URL, WA_SCHEMA: '  ', WA_ACCOUNT: '' })).toMatchObject({
      schema: 'whatsapp',
      account: undefined
    });
  });

  it('names the missing database URL', () => {
    expect(() => configFromEnv({})).toThrow(new EnvError(
      'WA_DATABASE_URL is required (a Postgres URL, e.g. postgres://user:pass@host:5432/db)'
    ));
  });

  it.each([
    [{ WA_ACCOUNT: 'Main' }, /WA_ACCOUNT "Main" is not a valid account name/],
    [{ WA_ACCOUNT: '1abc' }, /WA_ACCOUNT "1abc"/],
    [{ WA_ACCOUNT: 'a'.repeat(33) }, /not a valid account name/],
    [{ WA_SCHEMA: 'my-schema' }, /WA_SCHEMA must be a lowercase identifier/],
    [{ WA_SEARCH_CONFIG: "simple'; drop" }, /WA_SEARCH_CONFIG must be a lowercase identifier/],
    [{ WA_SYNC_FULL_HISTORY: 'sometimes' }, /WA_SYNC_FULL_HISTORY must be true or false/],
    [{ WA_LOG_LEVEL: 'verbose' }, /WA_LOG_LEVEL must be one of trace, debug, info, warn, error/]
  ])('rejects %j', (extra, message) => {
    expect(() => configFromEnv({ WA_DATABASE_URL: URL, ...extra })).toThrow(message);
  });
});

/** How `pg` resolves a connection: pure, it opens nothing. A variable specifier: `pg` ships no types. */
const CONNECTION_PARAMETERS = 'pg/lib/connection-parameters.js';
const { default: ConnectionParameters } = (await import(CONNECTION_PARAMETERS)) as {
  default: new (config: unknown) => {
    host: string;
    port: number;
    database: string;
    user: string;
    password: string | null;
    ssl: unknown;
  };
};

/** What libpq's environment would supply if the connection left anything to it. */
const TRAPS = { PGHOST: '/tmp/wa-trap-host', PGPORT: '6999', PGDATABASE: 'trap_db', PGUSER: 'trap_user' };

/** Errors whose message must not repeat the value. */
function rejection(url: string): Error {
  try {
    parseDatabaseUrl(url, 'WA_DATABASE_URL');
  } catch (err) {
    return err as Error;
  }
  throw new Error(`accepted ${url}`);
}

describe('parseDatabaseUrl', () => {
  beforeEach(() => {
    for (const [name, value] of Object.entries(TRAPS)) {
      vi.stubEnv(name, value);
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    ['postgres://user:pass@db.example:5432/archive', 'db.example', 5432, 'archive', 'user'],
    ['postgresql://user@db.example/archive', 'db.example', 5432, 'archive', 'user'],
    ['PostgreSQL://user@db.example/archive', 'db.example', 5432, 'archive', 'user'],
    ['postgres://user@[::1]:6543/archive', '::1', 6543, 'archive', 'user'],
    ['postgres://user@[2001:db8::7]/archive', '2001:db8::7', 5432, 'archive', 'user'],
    ['postgres://us%40er:p%40ss@db.example/my%20archive', 'db.example', 5432, 'my archive', 'us@er'],
    // The shape scripts/pg-ephemeral.sh prints: the socket directory in ?host= wins over the host.
    ['postgres://postgres@localhost:54329/postgres?host=/tmp/pg-ephemeral-x/socket', '/tmp/pg-ephemeral-x/socket', 54329, 'postgres', 'postgres'],
    // A user with no host before the path: the socket comes from ?host=, the port is 5432.
    ['postgres://user@/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5432, 'archive', 'user'],
    ['postgres://user:pass@/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5432, 'archive', 'user'],
    ['POSTGRES://user@/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5432, 'archive', 'user'],
    // No user in the URL: `pg` takes PGUSER, which chooses who connects, never where.
    ['postgres://@/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5432, 'archive', TRAPS.PGUSER],
    ['postgres:///archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5432, 'archive', TRAPS.PGUSER],
    // No host but a port: the socket of that port in the ?host= directory.
    ['postgres://user@:5433/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5433, 'archive', 'user'],
    ['postgres://:5433/archive?host=/tmp/pg-socket', '/tmp/pg-socket', 5433, 'archive', TRAPS.PGUSER],
    // A fully qualified name, with its trailing dot.
    ['postgres://user@db.example./archive', 'db.example.', 5432, 'archive', 'user'],
    // The ends of the port range: never 0, which `pg` would read as no port.
    ['postgres://user@db.example:1/archive', 'db.example', 1, 'archive', 'user'],
    ['postgres://user@db.example:65535/archive', 'db.example', 65535, 'archive', 'user'],
    // A "+" outside the query is literal, as in libpq.
    ['postgres://us+er@db.example/my+archive', 'db.example', 5432, 'my+archive', 'us+er'],
    // Blanks around the value, as a hand-edited environment file may leave them.
    ['  postgres://user@db.example/archive\n', 'db.example', 5432, 'archive', 'user']
  ])('%s connects knex to %s:%d, database %s, as %s', async (url, host, port, database, user) => {
    const db = knex({ client: 'pg', connection: parseDatabaseUrl(url) });
    try {
      expect(new ConnectionParameters(db.client.connectionSettings)).toMatchObject({ host, port, database, user });
    } finally {
      await db.destroy();
    }
  });

  it('turns TLS off for a socket, whatever PGSSLMODE says, since Postgres refuses it there', async () => {
    vi.stubEnv('PGSSLMODE', 'require');
    for (const url of ['postgres://user@/archive?host=/tmp/pg-socket', 'postgres://user@/archive?host=/tmp/pg-socket&sslmode=disable']) {
      const db = knex({ client: 'pg', connection: parseDatabaseUrl(url) });
      try {
        expect(new ConnectionParameters(db.client.connectionSettings)).toMatchObject({ host: '/tmp/pg-socket', ssl: false });
      } finally {
        await db.destroy();
      }
    }
  });

  it('decodes the user and the password', () => {
    expect(parseDatabaseUrl('postgres://us%40er:p%40ss%23w%3Ard@db.example:6543/archive')).toEqual({
      host: 'db.example',
      port: 6543,
      database: 'archive',
      user: 'us@er',
      password: 'p@ss#w:rd'
    });
  });

  it.each([
    ['disable', false],
    ['verify-full', true],
    ['no-verify', { rejectUnauthorized: false }]
  ])('reads sslmode=%s as ssl %j', (mode, ssl) => {
    expect(parseDatabaseUrl(`postgres://user@db.example/archive?sslmode=${mode}`).ssl).toEqual(ssl);
  });

  it.each([
    ['postgres://user:s3cret-pw@[bad/archive', /is not a valid URL/],
    ['mysql://user:s3cret-pw@db.example/archive', /must start with postgres:\/\/ or postgresql:\/\//],
    // Without the two slashes `pg` reads the rest as a path: `postgres:db` is database "b".
    ['postgres:db?host=/tmp/s', /must start with postgres:\/\/ or postgresql:\/\//],
    ['postgres:/db?host=/tmp/s', /must start with postgres:\/\/ or postgresql:\/\//],
    ['postgres://user:s3cret-pw@/archive', /must name a host/],
    ['postgres://@/archive', /must name a host/],
    ['postgres://user:s3cret-pw@db.example:5432', /must name a database/],
    ['postgres://user:s3cret-pw@db.example:5432/', /must name a database/],
    ['postgres://user:s3cret-pw@db.example/a%2Fb', /must name a single database/],
    ['postgres://user:s3cret-pw@db.example/a/b', /must name a single database/],
    ['postgres://user:s3cret-pw@%2Ftmp%2Fsock/archive', /has a host that is not a hostname/],
    ['postgres://user:s3cret-pw@db.example/archive#frag', /must not have a fragment/],
    ['postgres://user:s3cret-pw@db.example/archive?x=1#?host=/tmp/s', /must not have a fragment/],
    ['postgres://user:s3cret-pw@/archive?host=/tmp/a&host=/tmp/b', /must not repeat \?host=/],
    ['postgres://user:s3cret-pw@/archive?host=', /must give \?host= as an absolute socket directory/],
    ['postgres://user:s3cret-pw@/archive?host=%20', /must give \?host= as an absolute socket directory/],
    ['postgres://user:s3cret-pw@/archive?host=%20/tmp/s', /must give \?host= as an absolute socket directory/],
    ['postgres://user:s3cret-pw@db.example/archive?host=localhost', /must give \?host= as an absolute socket directory/],
    ['postgres://user:s3cret-pw@/archive?host=relative/dir', /must give \?host= as an absolute socket directory/],
    ['postgres://user:s3cret-pw@db.example:6543/archive?port=5432', /does not take the parameter\(s\) "port"/],
    ['postgres://user:s3cret-pw@/archive?host=localhost&port=5432', /does not take the parameter\(s\) "port"/],
    ['postgres://user:s3cret-pw@db.example/archive?sslmode=disabled', /must give one sslmode of disable, verify-full, no-verify/],
    ['postgres://user:s3cret-pw@db.example/archive?sslmode=prefer', /must give one sslmode of disable, verify-full, no-verify/],
    ['postgres://user:s3cret-pw@db.example/archive?sslmode=require', /must give one sslmode of disable, verify-full, no-verify/],
    ['postgres://user:s3cret-pw@db.example/archive?sslmode=verify-ca', /must give one sslmode of disable, verify-full, no-verify/],
    ['postgres://user:s3cret-pw@db.example/archive?sslmode=disable&sslmode=verify-full', /must give one sslmode of/],
    ['postgres://user:s3cret-pw@db.example:0/archive', /must give a port from 1 to 65535/],
    ['postgres://user:s3cret-pw@db.example:65536/archive', /is not a valid URL/],
    ['postgres://user:s3cret-pw@:5433/archive', /must name a host/],
    ['postgres://user:s3cret-pw@/archive?host=/tmp/s%20', /must give \?host= as an absolute socket directory/],
    ['postgres://us%ZZer:s3cret-pw@db.example/archive', /has a malformed %-escape in the user/],
    ['postgres://user:s3cret-pw%G1@db.example/archive', /has a malformed %-escape in the password/],
    // NUL separates the fields of pg's startup message: one in a value would inject parameters.
    ['postgres://user%00search_path:s3cret-pw@db.example/archive', /has a control character in the user/],
    ['postgres://user:s3cret-pw%00x@db.example/archive', /has a control character in the password/],
    ['postgres://user:s3cret-pw@db.example/archive%00options', /has a control character in the database/],
    ['postgres://user:s3cret-pw@db.example/archive%1B', /has a control character in the database/],
    ['postgres://user:s3cret-pw@/archive?host=/tmp/s%00x', /has a control character in the socket directory/],
    ['postgres://user:s3cret-pw@/archive?host=/tmp/s%7F', /has a control character in the socket directory/],
    // The last control character; a space (%20) is not one.
    ['postgres://user%1F:s3cret-pw@db.example/archive', /has a control character in the user/],
    // Raw blanks and controls, which `new URL` would silently drop.
    ['postgres://us\ter:s3cret-pw@db.example/archive', /must not contain blanks or control characters/],
    ['postgres://user:s3cret-pw@ho\nst/archive', /must not contain blanks or control characters/],
    ['postgres://user:s3cret-pw@/archive?host=/tmp/\tx', /must not contain blanks or control characters/],
    ['postgres://user:s3cret pw@db.example/archive', /must not contain blanks or control characters/],
    // `new URL` would resolve these to another database.
    ['postgres://user:s3cret-pw@db.example/x/%2e%2e/prod', /must name a single database/],
    ['postgres://user:s3cret-pw@db.example/a/../archive', /must name a single database/],
    ['postgres://user:s3cret-pw@db.example/../archive', /must name a single database/],
    // A "/" in the password (base64, say) ends the authority early.
    ['postgres://user:s3cr/et-pw@db.example/archive', /has an "@" after the host: write a "\/" in the user or password as %2F/],
    // C1 controls, decoded and raw.
    ['postgres://user:s3cret-pw@db.example/arc%C2%85hive', /has a control character in the database/],
    ['postgres://user:s3cret-pw@db.example/arc\u0085hive', /must not contain blanks or control characters/],
    // URLSearchParams would read "+" as a space.
    ['postgres://user:s3cret-pw@/archive?host=/tmp/a+b', /must not have a "\+" in the query: write %2B/],
    // pg's SSL request through a socket is refused by Postgres: it would never connect.
    ['postgres://user:s3cret-pw@/archive?host=/tmp/s&sslmode=verify-full', /sslmode does not apply to a socket directory/],
    ['postgres://user:s3cret-pw@db.example/archive?host=/tmp/s&sslmode=no-verify', /sslmode does not apply to a socket directory/]
  ])('rejects %s without repeating it', (url, message) => {
    const error = rejection(url);
    expect(error).toBeInstanceOf(EnvError);
    expect(error.message).toMatch(new RegExp(`^WA_DATABASE_URL ${message.source}`));
    expect(error.message).not.toContain('s3cret-pw');
    expect(error.message).not.toContain('db.example');
  });

  it.each(['hostaddr=10.0.0.1', 'options=-csearch_path%3Dx', 'service=prod', 'user=x', 'password=x', 'dbname=x', 'application_name=x'])(
    'refuses the parameter in ?%s, naming it',
    parameter => {
      const name = parameter.split('=')[0]!;
      expect(rejection(`postgres://user@db.example/archive?${parameter}`).message).toContain(
        `does not take the parameter(s) "${name}"`
      );
    }
  );

  it('reports WA_DATABASE_URL through configFromEnv', () => {
    expect(() => configFromEnv({ WA_DATABASE_URL: 'postgres://user@/archive' })).toThrow(/^WA_DATABASE_URL must name a host/);
  });
});

describe('paths and URLs', () => {
  it.each(['WA_MEDIA_DIR', 'WA_AUTH_DIR'])('requires %s to be absolute', name => {
    expect(() => configFromEnv({ WA_DATABASE_URL: URL, [name]: 'wa-media' })).toThrow(
      new EnvError(`${name} must be an absolute path (got "wa-media")`)
    );
    expect(() => configFromEnv({ WA_DATABASE_URL: URL, [name]: './wa-media' })).toThrow(/must be an absolute path/);
  });

  it.each([
    ['ftp://stt.example/', /must be an http:\/\/ or https:\/\/ URL/],
    ['not a url s3cret-pw', /must be an http:\/\/ or https:\/\/ URL/],
    ['https://user:s3cret-pw@stt.example/', /must not contain user:password/]
  ])('rejects WA_WHISPER_URL %s without repeating it', (url, message) => {
    expect(() => configFromEnv({ WA_DATABASE_URL: URL, WA_WHISPER_URL: url })).toThrow(message);
    expect(() => configFromEnv({ WA_DATABASE_URL: URL, WA_WHISPER_URL: url })).not.toThrow(/s3cret-pw|stt\.example/);
  });
});

describe('booleans', () => {
  it.each([
    ['true', true],
    ['1', true],
    ['yes', true],
    ['false', false],
    ['0', false],
    ['no', false],
    ['NO', false]
  ])('reads %s as %s', (raw, expected) => {
    expect(configFromEnv({ WA_DATABASE_URL: URL, WA_SYNC_FULL_HISTORY: raw }).syncFullHistory).toBe(expected);
  });
});

describe('required', () => {
  it('returns the setting or says which variable the command needs', () => {
    const config = configFromEnv({ WA_DATABASE_URL: URL, WA_MEDIA_DIR: '/m' });
    expect(required(config, 'mediaDir', 'files')).toBe('/m');
    expect(() => required(config, 'authDir', 'start')).toThrow('start needs WA_AUTH_DIR');
    expect(() => required(config, 'account', 'start')).toThrow('start needs WA_ACCOUNT (or --account)');
  });
});
