/**
 * The binary's own commands, without the process: `migrate` and `demo seed`
 * against a schema of their own, delegation to the core's CLI, help and errors.
 * `link` never gets as far as opening a WhatsApp connection here, and `start`
 * runs only with an empty session folder, where the bot does not connect.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connect, schemaPool, settingsOf, tablesIn, TEST_DATABASE_URL, untrack } from '../test/helpers.ts';
import { runCli, usage } from './cli.ts';
import type { DatabaseConnection } from './env.ts';
import { CORE_BOOLEAN_FLAGS, CORE_COMMANDS, help, main, PROGRAM, type MainIo } from './main.ts';

let db: Knex;
let mediaDir: string;
const schemas = schemaPool(() => db);

beforeAll(async () => {
  db = connect();
  mediaDir = await mkdtemp(join(tmpdir(), 'wa-main-'));
});

afterAll(async () => {
  await schemas.dropAll();
  await db.destroy();
  await rm(mediaDir, { recursive: true, force: true });
});

async function run(argv: string[], env: Record<string, string> = {}, extra: Partial<MainIo> = {}) {
  const result = { code: -1, out: '', err: '' };
  result.code = await main(argv, {
    env,
    stdout: text => {
      result.out += text;
    },
    stderr: text => {
      result.err += text;
    },
    shutdownSignal: () => Promise.reject(new Error('start must not run in tests')),
    ...extra
  });
  return result;
}

/** A pool of its own per command, so the test can see whether main closed it. */
function trackedOpen(): { openDb: (connection: DatabaseConnection) => Knex; destroyed: () => number } {
  const spies: { mock: { calls: unknown[] } }[] = [];
  return {
    openDb: connection => {
      const opened = connect(connection);
      spies.push(vi.spyOn(opened, 'destroy'));
      return opened;
    },
    destroyed: () => spies.filter(spy => spy.mock.calls.length > 0).length
  };
}

describe('main', () => {
  it('help (and no command) prints its commands and the core usage, needing no environment', async () => {
    for (const argv of [['help'], [], ['--help']]) {
      const { code, out, err } = await run(argv);
      expect({ code, err }).toEqual({ code: 0, err: '' });
      expect(out).toBe(`${help()}\n`);
    }
    expect(help()).toContain(usage(PROGRAM));
    expect(help()).toMatch(/demo seed \[--account A\]/);
  });

  it('migrate, demo seed and a delegated search work end to end', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next(), WA_MEDIA_DIR: mediaDir };

    const migrated = await run(['migrate'], env);
    expect(migrated).toMatchObject({ code: 0, err: '' });
    expect(migrated.out).toMatch(/applied 001_initial/);
    expect((await run(['migrate'], env)).out).toMatch(/already up to date/);

    const seeded = await run(['demo', 'seed'], env);
    expect(seeded).toMatchObject({ code: 0, err: '' });
    expect(seeded.out).toMatch(/^demo account demo: 3 chats, 12 messages, 2 sends in the outbox, 3 files/);

    const found = await run(['search', 'quote', '--account', 'demo', '--json'], env);
    expect(found).toMatchObject({ code: 0, err: '' });
    const { messages } = JSON.parse(found.out) as { messages: { filename: string | null }[] };
    expect(messages.map(m => m.filename)).toContain('quote.pdf');

    const withDefault = await run(['chats', '--json'], { ...env, WA_ACCOUNT: 'demo' });
    expect((JSON.parse(withDefault.out) as { chats: unknown[] }).chats).toHaveLength(3);
  });

  it('reports a missing variable before touching the database', async () => {
    expect(await run(['status'])).toEqual({
      code: 1,
      out: '',
      err: 'error: WA_DATABASE_URL is required (a Postgres URL, e.g. postgres://user:pass@host:5432/db)\n'
    });
    expect(await run(['status'], { WA_DATABASE_URL: TEST_DATABASE_URL })).toEqual({
      code: 1,
      out: '',
      err: 'error: status needs WA_MEDIA_DIR\n'
    });
    expect((await run(['start'], { WA_DATABASE_URL: TEST_DATABASE_URL })).err).toBe(
      'error: start needs WA_ACCOUNT (or --account)\n'
    );
  });

  it('answers --help after any command, needing no environment', async () => {
    for (const argv of [['chats', '--help'], ['migrate', '--help'], ['send', '15550100101', '--text', '--help']]) {
      expect(await run(argv)).toEqual({ code: 0, out: `${help()}\n`, err: '' });
    }
  });

  it('with --json, reports a configuration error as a config document on stderr', async () => {
    const result = await run(['status', '--json'], { WA_DATABASE_URL: 'postgres://u:pw-123@[bad/db' });

    expect(result.code).toBe(1);
    expect(result.out).toBe('');
    const lines = result.err.trimEnd().split('\n');
    expect(JSON.parse(lines.at(-1)!)).toEqual({
      error: { code: 'config', message: expect.stringMatching(/^WA_DATABASE_URL is not a valid URL/) }
    });
    expect(result.err).not.toContain('pw-123');
    expect((await run(['chats', '--json'], { WA_DATABASE_URL: TEST_DATABASE_URL })).err).toBe(
      '{"error":{"code":"config","message":"chats needs WA_MEDIA_DIR"}}\n'
    );
  });

  it('with an unreachable database, writes nothing to stdout and ends stderr with an internal document', async () => {
    // A socket directory that does not exist: the connection fails without any network.
    const unreachable = `postgres://u@/db?host=/tmp/wa-no-socket-${randomBytes(6).toString('hex')}`;
    const env = { WA_DATABASE_URL: unreachable, WA_MEDIA_DIR: mediaDir, WA_ACCOUNT: 'demo' };
    const log = vi.spyOn(console, 'log');
    try {
      for (const argv of [['chats', '--json'], ['status', '--json']]) {
        // The default openDb: knex's own logger is what would write to stdout.
        const result = await run(argv, env);
        expect(result).toMatchObject({ code: 1, out: '' });
        expect(JSON.parse(result.err.trimEnd().split('\n').at(-1)!)).toEqual({
          error: { code: 'internal', message: expect.any(String) }
        });
      }
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('reports an unknown flag of its own commands as a usage error, before the environment', async () => {
    const result = await run(['migrate', '--bogus']);
    expect(result).toMatchObject({ code: 2, out: '', err: expect.stringMatching(/^error: migrate does not take --bogus\n/) });
  });

  it('migrate --baseline adopts untracked tables that plain migrate refuses', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next() };
    await run(['migrate'], env);
    await untrack(db, env.WA_SCHEMA);

    expect(await run(['migrate'], env)).toMatchObject({ code: 1, err: expect.stringMatching(/not tracked/) });
    expect(await run(['migrate', '--baseline'], env)).toMatchObject({
      code: 0,
      out: expect.stringMatching(/baselined 001_initial/)
    });
  });

  it('closes the database whether the command succeeds or fails', async () => {
    const tracked = trackedOpen();
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next() };

    expect((await run(['migrate'], env, { openDb: tracked.openDb })).code).toBe(0);
    expect(tracked.destroyed()).toBe(1);
    const refused = await run(['migrate'], { ...env, WA_SEARCH_CONFIG: 'english' }, { openDb: tracked.openDb });
    expect(refused).toMatchObject({ code: 1, err: expect.stringMatching(/migrated with text-search configuration/) });
    expect(tracked.destroyed()).toBe(2);
  });

  it('start runs the account given by --account over WA_ACCOUNT', async () => {
    const schema = schemas.next();
    const authDir = await mkdtemp(join(tmpdir(), 'wa-main-auth-'));
    const env = {
      WA_DATABASE_URL: TEST_DATABASE_URL,
      WA_SCHEMA: schema,
      WA_MEDIA_DIR: mediaDir,
      WA_AUTH_DIR: authDir,
      WA_ACCOUNT: 'from-env'
    };
    await run(['migrate'], env);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      // An empty session folder: the bot writes its first heartbeat, finds no
      // session and does not connect; the signal then stops it.
      const started = await run(['start', '--account', 'from-flag'], env, {
        shutdownSignal: () => Promise.resolve('SIGTERM')
      });
      expect(started).toMatchObject({ code: 0, err: 'SIGTERM: stopping\n' });
    } finally {
      log.mockRestore();
      await rm(authDir, { recursive: true, force: true });
    }
    const slugs = await db.withSchema(schema).table('wa_events').distinct('slug').pluck('slug');
    expect(slugs).toEqual(['from-flag']);
  });

  it('link checks --account before touching the session folder', async () => {
    // Under a regular file: if link went on, it would fail creating the folder,
    // before any connection, instead of reporting the account.
    const file = join(mediaDir, 'not-a-folder');
    await writeFile(file, '');
    const authDir = join(file, 'auth');

    expect(await run(['link', '--account', 'Bad Name'], { WA_DATABASE_URL: TEST_DATABASE_URL, WA_AUTH_DIR: authDir })).toEqual({
      code: 2,
      out: '',
      err:
        'error: --account "Bad Name" is not a valid account name (lowercase letter first, then up to 31 lowercase letters, digits, "-" or "_")\n' +
        `(run "${PROGRAM} help" for the commands)\n`
    });
  });

  it('rejects unknown flags and stray arguments with exit 2', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_MEDIA_DIR: mediaDir };
    expect(await run(['migrate', '--force'], env)).toMatchObject({ code: 2, err: expect.stringMatching(/migrate does not take --force/) });
    expect(await run(['link', 'now'], env)).toMatchObject({ code: 2 });
  });

  // An empty environment: each mistake must be reported as such, not as the
  // missing WA_DATABASE_URL (or WA_AUTH_DIR) that would come after it.
  it.each([
    [['demo', 'plant'], /^error: usage: demo seed \[--account A\]\n/],
    [['demo'], /^error: usage: demo seed/],
    [['demo', 'seed', 'extra'], /^error: usage: demo seed/],
    [['demo', 'seed', '--account', 'Bad Name'], /^error: --account "Bad Name" is not a valid account name/],
    [['start', '--account'], /^error: --account needs a value\n/],
    [['start', '--account='], /^error: --account needs a value\n/],
    [['start', '--account', 'Bad Name'], /^error: --account "Bad Name" is not a valid account name/],
    [['link', '--phone'], /^error: --phone needs a value\n/],
    [['link', '--account='], /^error: --account needs a value\n/],
    [['migrate', '--baseline=yes'], /^error: --baseline takes no value\n/],
    [['migrate', '--baseline='], /^error: --baseline takes no value\n/]
  ])('reports %j as a usage error before reading the environment', async (argv, message) => {
    const result = await run(argv);
    expect(result).toMatchObject({ code: 2, out: '', err: expect.stringMatching(message) });
  });

  it('runs nothing when --baseline is given a value', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next() };
    expect(await run(['migrate', '--baseline=yes'], env)).toMatchObject({ code: 2, out: '' });
    const { rows } = (await db.raw('select 1 from pg_namespace where nspname = ?', [env.WA_SCHEMA])) as { rows: unknown[] };
    expect(rows).toHaveLength(0);
  });

  it('start reports knex warnings on stderr, every line marked, and nothing on stdout', async () => {
    const authDir = await mkdtemp(join(tmpdir(), 'wa-main-auth-'));
    // A socket directory that does not exist: the connection fails without any network.
    // The form knex's own URL parser cannot read (no host before the path).
    const socketDir = `/tmp/wa-no-socket-${randomBytes(6).toString('hex')}`;
    const unreachable = `postgres://u@/db?host=${socketDir}`;
    const env = { WA_DATABASE_URL: unreachable, WA_MEDIA_DIR: mediaDir, WA_AUTH_DIR: authDir, WA_ACCOUNT: 'demo' };
    const log = vi.spyOn(console, 'log');
    const result = { code: -1, out: '', err: '' };
    try {
      // The default openDb: the bot's first query cannot get a connection.
      const failure = await main(['start'], {
        env,
        stdout: text => {
          result.out += text;
        },
        stderr: text => {
          result.err += text;
        },
        shutdownSignal: () => Promise.reject(new Error('start must not get this far'))
      }).catch((err: unknown) => err);
      expect(failure).toBeInstanceOf(Error);
      expect(result.out).toBe('');
      expect(result.err).toMatch(/^knex: Acquire connection error: /m);
      // Where it tried: the socket of the URL, not PGHOST nor localhost.
      expect(result.err).toContain(`${socketDir}/.s.PGSQL.5432`);
      const lines = result.err.trimEnd().split('\n');
      expect(lines.length).toBeGreaterThan(1);
      expect(lines.filter(line => !line.startsWith('knex: '))).toEqual([]);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      await rm(authDir, { recursive: true, force: true });
    }
  });

  it.each([
    [['--json', 'status']],
    [['status', '--json=true']],
    [['--account', 'demo', '--json', 'chats']]
  ])('reports a configuration error of %j as a config document', async argv => {
    const result = await run(argv, { WA_DATABASE_URL: 'postgres://u:pw-123@/db' });
    expect(result).toMatchObject({ code: 1, out: '' });
    expect(JSON.parse(result.err.trimEnd().split('\n').at(-1)!)).toEqual({
      error: { code: 'config', message: expect.stringMatching(/^WA_DATABASE_URL must name a host/) }
    });
    expect(result.err).not.toContain('pw-123');
  });

  it('reports an unknown command as a usage error, before the environment', async () => {
    expect(await run(['bogus'])).toEqual({
      code: 2,
      out: '',
      err: `error: unknown command: bogus\n(run "${PROGRAM} help" for the commands)\n`
    });
    expect(await run(['--json', 'bogus'])).toEqual({
      code: 2,
      out: '',
      err: '{"error":{"code":"usage","message":"unknown command: bogus"}}\n'
    });
  });

  it.each([['123'], ['1555010'], ['1555010012345678'], ['+1 555 0100 123'], ['15550100123x'], ['++15550100123']])(
    'refuses link --phone %s before the environment',
    async phone => {
      expect(await run(['link', '--phone', phone])).toMatchObject({
        code: 2,
        out: '',
        err: expect.stringMatching(/^error: --phone must be the full number with country code/)
      });
    }
  );

  it.each([['15550100'], ['+155501001234567']])('accepts link --phone %s and goes on to the environment', async phone => {
    expect(await run(['link', '--phone', phone])).toMatchObject({ code: 1, err: expect.stringMatching(/WA_DATABASE_URL is required/) });
  });

  it.each([
    [['migrate', '--__proto__']],
    [['start', '--__proto__=x']],
    [['link', '--constructor']],
    [['demo', 'seed', '--prototype']]
  ])('refuses %j as an unknown flag', async argv => {
    expect(await run(argv)).toMatchObject({ code: 2, out: '', err: expect.stringMatching(/ does not take --(__proto__|constructor|prototype)\n/) });
  });

  it('refuses a schema whose names are taken, exit 1 and the list of names, creating nothing', async () => {
    const schema = schemas.next();
    await db.raw('create schema ??', [schema]);
    await db.raw('create table ??.wa_settings (key int primary key, value int, updated_at int)', [schema]);

    const result = await run(['migrate'], { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schema });

    expect(result).toEqual({
      code: 1,
      out: '',
      err:
        `error: schema "${schema}" has objects named like the package's tables, indexes or sequences that the ` +
        'package did not create; nothing was changed\n' +
        '  - table "wa_settings" lacks the column(s) key text, value text, updated_at timestamp with time zone; ' +
        'has column(s) the package does not create: key integer, value integer, updated_at integer\n'
    });
    expect(await tablesIn(db, schema)).toEqual(['wa_settings']);
  });

  it('reports a database failure during migrate on one line, exit 1, creating nothing', async () => {
    const schema = schemas.next();
    await db.raw('create schema ??', [schema]);
    // Tracking tables left locked: knex refuses to migrate.
    await db.raw('create table ??.wa_gateway_migrations (id serial primary key, name varchar(255), batch int, migration_time timestamptz)', [schema]);
    await db.raw('create table ??.wa_gateway_migrations_lock (index serial primary key, is_locked int)', [schema]);
    await db.raw('insert into ??.wa_gateway_migrations_lock (is_locked) values (1)', [schema]);

    const result = await run(['migrate'], { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schema });

    expect(result).toEqual({ code: 1, out: '', err: 'error: internal: Migration table is already locked\n' });
    expect(await tablesIn(db, schema)).toEqual(['wa_gateway_migrations', 'wa_gateway_migrations_lock']);
  });

  it('says an own command given after a flag must come first', async () => {
    expect(await run(['--account', 'main', 'migrate'])).toMatchObject({
      code: 2,
      out: '',
      err: expect.stringMatching(/^error: migrate must be the first argument\n/)
    });
    expect(await run(['--json', 'start'])).toEqual({
      code: 2,
      out: '',
      err: '{"error":{"code":"usage","message":"start must be the first argument"}}\n'
    });
  });

  // pg 8 warns on stderr for some sslmodes when it parses a URL; none may reach it.
  it.each(['disable', 'verify-full', 'no-verify'])(
    'with sslmode=%s, a later config error is the only line of stderr',
    async mode => {
      const result = await run(['chats', '--json'], { WA_DATABASE_URL: `postgres://u@db.invalid/app?sslmode=${mode}` });
      expect(result).toEqual({ code: 1, out: '', err: '{"error":{"code":"config","message":"chats needs WA_MEDIA_DIR"}}\n' });
    }
  );

  it.each(['require', 'prefer', 'verify-ca'])(
    'refuses sslmode=%s with a config document as the only line of stderr',
    async mode => {
      const result = await run(['chats', '--json'], {
        WA_DATABASE_URL: `postgres://u@db.invalid/app?sslmode=${mode}`,
        WA_MEDIA_DIR: mediaDir
      });
      expect(result).toMatchObject({ code: 1, out: '' });
      expect(result.err.endsWith('\n')).toBe(true);
      expect(result.err.trimEnd().split('\n')).toHaveLength(1);
      expect(JSON.parse(result.err)).toEqual({
        error: {
          code: 'config',
          message: expect.stringMatching(/^WA_DATABASE_URL must give one sslmode of disable, verify-full, no-verify;/)
        }
      });
    }
  );

  it('refuses one missing core table too, and does not rewrite wa_settings', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next() };
    await run(['migrate'], env);
    await db.raw('drop table ??.wa_outbox', [env.WA_SCHEMA]);
    await db.raw('delete from ??.wa_settings', [env.WA_SCHEMA]);

    expect(await run(['migrate'], env)).toMatchObject({
      code: 1,
      err: expect.stringMatching(/the core table\(s\) wa_outbox are missing; nothing was changed\n$/)
    });
    expect(await settingsOf(db, env.WA_SCHEMA)).toEqual({});
  });

  it('refuses to call a schema whose core tables are gone up to date, writing nothing', async () => {
    const env = { WA_DATABASE_URL: TEST_DATABASE_URL, WA_SCHEMA: schemas.next() };
    await run(['migrate'], env);
    await db.raw('drop table ??.wa_outbox', [env.WA_SCHEMA]);
    await db.raw('drop table ??.wa_events', [env.WA_SCHEMA]);
    const before = { tables: await tablesIn(db, env.WA_SCHEMA), settings: await settingsOf(db, env.WA_SCHEMA) };

    expect(await run(['migrate'], env)).toEqual({
      code: 1,
      out: '',
      err:
        `error: schema "${env.WA_SCHEMA}" has 001_initial recorded in wa_gateway_migrations, but the core table(s) ` +
        'wa_events, wa_outbox are missing; nothing was changed\n'
    });
    expect({ tables: await tablesIn(db, env.WA_SCHEMA), settings: await settingsOf(db, env.WA_SCHEMA) }).toEqual(before);
  });

  it.each([
    [
      'an AggregateError, by the messages of its errors',
      new AggregateError([new Error('connect ECONNREFUSED ::1:5433'), new Error('connect ECONNREFUSED 127.0.0.1:5433')]),
      'connect ECONNREFUSED ::1:5433; connect ECONNREFUSED 127.0.0.1:5433'
    ],
    ['an AggregateError with no errors, by its code', Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    ['an error of several lines, on one', new Error('first line\nsecond line\r\n\tthird'), 'first line second line third'],
    ['an error with a line separator, on one', new Error('a\u2028b'), 'a b'],
    // Blank once cleaned: the next candidate, never an empty message.
    ['a blank message, by its code', Object.assign(new Error('\n'), { code: 'ECONNRESET' }), 'ECONNRESET'],
    [
      'an AggregateError with a blank message, by its errors',
      new AggregateError([new Error('inner a'), new Error('inner b')], '\n'),
      'inner a; inner b'
    ],
    ['an AggregateError inside another, by the innermost message', new AggregateError([new AggregateError([new Error('deep')])]), 'deep'],
    ['a message of spaces', new Error('   '), 'unknown error'],
    ['a message of a no-break space', new Error('\u00a0'), 'unknown error'],
    ['a message of a C1 next-line', new Error('\u0085'), 'unknown error'],
    ['a message of a line separator', new Error('\u2028'), 'unknown error'],
    ['a value that cannot become text', Object.create(null) as unknown as Error, 'unknown error']
  ])('reports a migrate failure that is %s', async (_case, error, message) => {
    const result = await run(['migrate'], { WA_DATABASE_URL: TEST_DATABASE_URL }, {
      openDb: () => {
        throw error;
      }
    });
    expect(result).toEqual({ code: 1, out: '', err: `error: internal: ${message}\n` });
  });
});

/** runCli up to its usage checks: none of these invocations gets as far as the database. */
async function cliUsage(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const result = { code: -1, out: '', err: '' };
  result.code = await runCli(argv, {
    ctx: { db: undefined as unknown as Knex, schema: 'unused' },
    program: PROGRAM,
    mediaDir: '/unused',
    sleep: () => Promise.resolve(),
    now: () => new Date(),
    stdout: text => {
      result.out += text;
    },
    stderr: text => {
      result.err += text;
    }
  });
  return result;
}

describe('the core command line, as main reads it', () => {
  const section = usage(PROGRAM).split('\nOptions:')[0]!;
  const listed = [...section.matchAll(/^ {2}([a-z][a-z-]*)(?= |$)/gm)].map(m => m[1]!).filter(name => name !== 'help');

  it('knows the same commands as runCli', async () => {
    expect(new Set(listed)).toEqual(CORE_COMMANDS);
    for (const command of CORE_COMMANDS) {
      expect((await cliUsage([command, '--no-such-flag'])).err).toMatch(`${command} does not take --no-such-flag`);
    }
  });

  it('takes as boolean exactly the flags runCli takes as boolean', async () => {
    const flags = new Set([...usage(PROGRAM).matchAll(/--([a-z][a-z-]*)/g)].map(m => m[1]!));
    for (const flag of flags) {
      // A boolean flag leaves the next word as the command; any other takes it as its value.
      const { code } = await cliUsage([`--${flag}`, 'no-such-command']);
      expect({ flag, boolean: code === 2 }).toEqual({ flag, boolean: CORE_BOOLEAN_FLAGS.has(flag) });
    }
  });
});
