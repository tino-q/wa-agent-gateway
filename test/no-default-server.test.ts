import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { expect, it } from 'vitest';

it('runs every test file with libpq defaults that reach no server', () => {
  const host = process.env['PGHOST'];
  // The setup file's own directory, not whatever the shell had.
  expect(host).toMatch(/^\/tmp\/wa-gateway-tests-no-server-[0-9a-f]{12}$/);
  expect(isAbsolute(host!) && !existsSync(host!)).toBe(true);
  expect(process.env['PGPORT']).toBe('1');
  for (const name of ['PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE']) {
    expect({ [name]: process.env[name] }).toEqual({ [name]: undefined });
  }
});
