/**
 * Command-line arguments and `--since` dates: what any CLI on top of the core
 * needs to read the same way. Usage texts belong to the host.
 */
import { CoreError } from './errors.ts';

export interface Flags {
  [key: string]: string | true;
}

/**
 * `--name value`, `--name=value` or a bare `--name` (becomes `true`);
 * everything else is an argument. `--name=value` takes the value as is, even if
 * it starts with `--` or is empty. A name in `booleans` never takes a value
 * after a space: `--json Alice` leaves `Alice` as an argument.
 */
export function parseFlags(
  argv: string[],
  booleans: ReadonlySet<string> = new Set()
): { args: string[]; flags: Flags } {
  const args: string[] = [];
  const flags: Flags = {};

  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i]!;
    if (!item.startsWith('--')) {
      args.push(item);
      continue;
    }
    const inline = /^--([^=]+)=(.*)$/s.exec(item);
    if (inline) {
      flags[inline[1]!] = inline[2]!;
      continue;
    }
    const name = item.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--') || booleans.has(name)) {
      flags[name] = true;
      continue;
    }
    flags[name] = next;
    i += 1;
  }
  return { args, flags };
}

// The offset is mandatory: without it the instant would depend on the machine's clock.
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/** `new Date` accepts `2026-11-31` and rolls it over to December 1st: a day that
 *  does not exist is rejected instead of reading from another one. */
function isCalendarDay(raw: string): boolean {
  const [year, month, day] = raw.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day));
  return date.getUTCMonth() === month! - 1 && date.getUTCDate() === day;
}

/**
 * Accepts a date (`2026-08-01`, midnight UTC), a window back from `now`
 * (`30d`, `12h`) or an exact instant with offset
 * (`2026-11-14T00:00:00+01:00`, `2026-11-14T11:18:03.512Z`).
 */
export function parseSince(raw: string, now: Date = new Date()): Date {
  const relative = /^(\d+)([dh])$/.exec(raw);
  const date = relative
    ? new Date(now.getTime() - Number(relative[1]) * (relative[2] === 'd' ? 86400000 : 3600000))
    : new Date(INSTANT.test(raw) ? raw : `${raw}T00:00:00Z`);
  // A window too large gives an Invalid Date, which may not reach a query.
  // Dates before year 1 are rejected too: no real window goes back that far,
  // and it keeps dates outside the database's range from reaching it.
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() < 1 || (!relative && !isCalendarDay(raw))) {
    throw new CoreError(
      'invalid_since',
      `invalid date: ${raw} (use YYYY-MM-DD, 30d, 12h or an instant with offset: 2026-11-14T00:00:00+01:00)`,
      { raw }
    );
  }
  return date;
}
