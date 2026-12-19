/**
 * The post-build step that makes dist/**\/*.d.ts resolvable by consumers:
 * relative `.ts` specifiers become `.js`, everything else is left alone.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'scripts', 'fix-dts-extensions.mjs');
const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })));
});

it('rewrites relative .ts specifiers in declarations, and nothing else', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wa-dts-'));
  dirs.push(dir);
  await mkdir(join(dir, 'schema'));
  const declaration = [
    "import type { Knex } from 'knex';",
    "import { a } from './a.ts';",
    'export { b } from "../b.ts";',
    "export * from './schema/c.ts';",
    "export type D = import('./d.ts').D;",
    "export declare const column = 'm.ts';"
  ].join('\n');
  await writeFile(join(dir, 'schema', 'index.d.ts'), declaration);
  await writeFile(join(dir, 'index.js'), "import { a } from './a.ts';\n");

  execFileSync(process.execPath, [script, dir], { stdio: 'pipe' });

  expect(await readFile(join(dir, 'schema', 'index.d.ts'), 'utf8')).toBe(
    [
      "import type { Knex } from 'knex';",
      "import { a } from './a.js';",
      'export { b } from "../b.js";',
      "export * from './schema/c.js';",
      "export type D = import('./d.js').D;",
      "export declare const column = 'm.ts';"
    ].join('\n')
  );
  // Only declarations: the emitted JavaScript is tsc's business.
  expect(await readFile(join(dir, 'index.js'), 'utf8')).toBe("import { a } from './a.ts';\n");
});
