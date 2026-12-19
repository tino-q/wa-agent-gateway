/**
 * Whatever reaches `pg` without its own host and port takes them from PGHOST
 * and PGPORT, else localhost:5432, where a real Postgres may listen. Before
 * every test file (and the global setup) they point at a socket directory that
 * does not exist, and the other libpq variables that could pick a server,
 * a database or credentials are gone: such a fallback fails instead of
 * reaching anything.
 */
import { randomBytes } from 'node:crypto';

const NO_SERVER_HOST = `/tmp/wa-gateway-tests-no-server-${randomBytes(6).toString('hex')}`;

process.env['PGHOST'] = NO_SERVER_HOST;
process.env['PGPORT'] = '1';
for (const name of ['PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGSERVICE', 'PGSERVICEFILE', 'PGPASSFILE']) {
  delete process.env[name];
}
