#!/usr/bin/env node
// Runs after `tsc` in `npm run build`. `rewriteRelativeImportExtensions` turns
// `./x.ts` into `./x.js` in the emitted JavaScript but not in the declarations,
// and a consumer's compiler cannot resolve `./x.ts` inside node_modules. This
// rewrites, in every dist/**/*.d.ts, the relative specifiers that end in `.ts`
// (in `from '...'`, `import('...')` and `export ... from '...'`) to `.js`.
// Bare specifiers (`knex`, `baileys`) are left alone.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const root = process.argv[2] ?? 'dist';
const SPECIFIER = /(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]*?)\.ts\2/g;

async function* declarations(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* declarations(path);
    } else if (entry.name.endsWith('.d.ts')) {
      yield path;
    }
  }
}

let files = 0;
let specifiers = 0;
for await (const path of declarations(root)) {
  const before = await readFile(path, 'utf8');
  const after = before.replace(SPECIFIER, (_match, lead, quote, base) => {
    specifiers += 1;
    return `${lead}${quote}${base}.js${quote}`;
  });
  if (after !== before) {
    await writeFile(path, after);
    files += 1;
  }
}
console.log(`fix-dts-extensions: ${specifiers} specifiers rewritten in ${files} files`);
