// Checks properties of the built package that no type check or unit test
// can see, because they only exist in dist/.
//
//  - The React entry ("react-inp-chunker") opens with a 'use client'
//    directive in every build, so React Server Components treat the hooks as
//    client code (see tsdown.config.ts).
//  - Nothing else carries it: not the framework-agnostic core
//    ("react-inp-chunker/core"), which must stay importable from server
//    code, not the shared chunks, and not the declaration files, where a
//    directive is a TypeScript error.
//
// Run after `npm run build`. Exits non-zero, listing every problem found.

import { readFile, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const DIRECTIVE = /^["']use client["'];?\s*$/;

const reactEntries = new Set([
  'index.js',
  'index.cjs',
  'production/index.js',
  'production/index.cjs',
]);

async function* walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

const problems = [];
const seen = new Set();

for await (const path of walk(dist)) {
  if (path.endsWith('.map')) continue;
  const name = relative(dist, path).split('\\').join('/');
  const source = await readFile(path, 'utf8');
  const firstLine = source.split('\n', 1)[0] ?? '';
  const opensWithDirective = DIRECTIVE.test(firstLine);

  if (reactEntries.has(name)) {
    seen.add(name);
    if (!opensWithDirective) {
      problems.push(`${name}: the React entry must open with 'use client'.`);
    }
  } else if (opensWithDirective || /["']use client["']/.test(source)) {
    problems.push(`${name}: only the React entry may carry 'use client'.`);
  }
}

for (const name of reactEntries) {
  if (!seen.has(name))
    problems.push(`${name}: missing from dist/ — run npm run build first.`);
}

if (problems.length > 0) {
  console.error(`Build output check failed:\n  ${problems.join('\n  ')}`);
  process.exit(1);
}

console.log(
  `Build output check passed: 'use client' on the ${String(reactEntries.size)} React entry files and nowhere else.`,
);
