import { expect, it } from 'vitest';
import { disposableDatabase } from './helpers.ts';

it.each([
  'postgres://postgres:postgres@localhost:5432/postgres',
  'postgres://postgres@localhost/postgres',
  'postgres://postgres@db.example:5432/postgres',
  // The socket of a real server, where the package of the distribution puts it.
  'postgres://postgres@/postgres?host=/run/postgresql',
  'postgres://postgres@:5432/postgres?host=/tmp/pg-socket'
])('refuses TEST_DATABASE_URL %s, on port 5432, before connecting', url => {
  expect(() => disposableDatabase(url)).toThrow(/^TEST_DATABASE_URL points at port 5432 \(by TCP or by socket\)/);
});

it.each([
  ['postgres://postgres@localhost:54329/postgres?host=/tmp/pg-ephemeral-x/socket', '/tmp/pg-ephemeral-x/socket', 54329],
  ['postgres://postgres:postgres@localhost:55432/postgres', 'localhost', 55432]
])('accepts %s, on another port', (url, host, port) => {
  expect(disposableDatabase(url)).toMatchObject({ host, port });
});

it('reads TEST_DATABASE_URL as WA_DATABASE_URL is read', () => {
  expect(() => disposableDatabase(undefined)).toThrow(/^TEST_DATABASE_URL is not set/);
  expect(() => disposableDatabase('postgres://postgres@/postgres')).toThrow(/^TEST_DATABASE_URL must name a host/);
});
