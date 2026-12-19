import { describe, it, expect } from 'vitest';
import { parseFlags, parseSince } from './args.ts';
import { CoreError } from './errors.ts';

const NOW = new Date('2030-01-10T12:00:00Z');
/** A window back from now that no date can hold. */
const HUGE_WINDOW = `${'9'.repeat(17)}d`;

function sinceError(raw: string): unknown {
  try {
    parseSince(raw, NOW);
  } catch (err) {
    return err;
  }
  return undefined;
}

describe('parseFlags', () => {
  it('separates arguments from flags, with and without a value', () => {
    expect(parseFlags(['chat', 'Alice', '--tail', '10', '--verbose'])).toEqual({
      args: ['chat', 'Alice'],
      flags: { tail: '10', verbose: true }
    });
  });

  it('a flag followed by another flag has no value', () => {
    expect(parseFlags(['--force', '--slug', 'acc1'])).toEqual({
      args: [],
      flags: { force: true, slug: 'acc1' }
    });
  });

  it('a boolean flag leaves the next word as an argument', () => {
    expect(parseFlags(['chat', '--json', 'Alice'], new Set(['json']))).toEqual({
      args: ['chat', 'Alice'],
      flags: { json: true }
    });
  });
});

describe('parseFlags with --name=value', () => {
  it('takes the value after the equals sign, even if it starts with -- or is empty', () => {
    expect(parseFlags(['send', '--text=--hello', '--id=abc=def', '--mime='])).toEqual({
      args: ['send'],
      flags: { text: '--hello', id: 'abc=def', mime: '' }
    });
  });

  it('does not consume the next word, and a boolean keeps the value it was given', () => {
    expect(parseFlags(['--limit=5', 'Alice', '--json=yes'], new Set(['json']))).toEqual({
      args: ['Alice'],
      flags: { limit: '5', json: 'yes' }
    });
  });

  it('takes a multi-line value whole', () => {
    expect(parseFlags(['--text=a\nb'])).toEqual({ args: [], flags: { text: 'a\nb' } });
  });

  it('a value given after a space may contain an equals sign', () => {
    expect(parseFlags(['--text', 'a=b'])).toEqual({ args: [], flags: { text: 'a=b' } });
  });
});

describe('parseSince', () => {
  it('accepts an absolute date and a relative window counted from now', () => {
    expect(parseSince('2026-08-01', NOW).toISOString()).toBe('2026-08-01T00:00:00.000Z');
    expect(parseSince('2d', NOW).toISOString()).toBe('2030-01-08T12:00:00.000Z');
    expect(parseSince('12h', NOW).toISOString()).toBe('2030-01-10T00:00:00.000Z');
  });

  it('an invalid date is an error with a code and the raw date, not a silent filter', () => {
    const err = sinceError('yesterday');
    expect(err).toBeInstanceOf(CoreError);
    expect(err).toMatchObject({ code: 'invalid_since', details: { raw: 'yesterday' } });
  });

  it('accepts an exact instant with offset and milliseconds', () => {
    expect(parseSince('2026-11-14T00:00:00+01:00', NOW).toISOString()).toBe('2026-11-13T23:00:00.000Z');
    expect(parseSince('2026-11-14T11:18:03.512Z', NOW).toISOString()).toBe('2026-11-14T11:18:03.512Z');
  });

  it('a window too large for a date is invalid_since, not an Invalid Date', () => {
    expect(sinceError(HUGE_WINDOW)).toMatchObject({
      code: 'invalid_since',
      details: { raw: HUGE_WINDOW }
    });
    expect(sinceError(`${'9'.repeat(17)}h`)).toMatchObject({ code: 'invalid_since' });
  });

  it('a window that lands before year 1 is invalid_since; one that lands in year 1 passes', () => {
    // NOW minus 741086 days is 0001-01-01T12:00Z: one more day is year 0.
    expect(parseSince('741086d', NOW).toISOString()).toBe('0001-01-01T12:00:00.000Z');
    expect(sinceError('741087d')).toMatchObject({ code: 'invalid_since', details: { raw: '741087d' } });
    expect(sinceError('3000000d')).toMatchObject({ code: 'invalid_since' });
    expect(sinceError('0000-12-31')).toMatchObject({ code: 'invalid_since' });
    expect(parseSince('0001-01-01', NOW).toISOString()).toBe('0001-01-01T00:00:00.000Z');
  });

  it('an instant without offset is rejected: it would depend on the machine clock', () => {
    expect(sinceError('2026-11-14T00:00:00')).toMatchObject({ code: 'invalid_since' });
  });

  it('a day that does not exist is rejected instead of rolling over to the next month', () => {
    expect(sinceError('2026-11-31T00:00:00Z')).toMatchObject({ code: 'invalid_since' });
    expect(sinceError('2026-02-30')).toMatchObject({ code: 'invalid_since' });
    expect(parseSince('2028-02-29', NOW).toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});
