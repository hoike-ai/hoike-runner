// Writes src/medium/browser/graphql-parse.generated.ts: graphql-js's own `parse`, bundled as text for the page (the request guard runs before any page script, where nothing can
// be imported). Run it when the `graphql` version changes.
//   node scripts/graphql-page.mjs           writes the file
//   node scripts/graphql-page.mjs --check   fails when the file is not what this version gives
import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FILE = join(ROOT, 'src/medium/browser/graphql-parse.generated.ts');
const { version } = JSON.parse(readFileSync(join(ROOT, 'node_modules/graphql/package.json'), 'utf8'));
const { outputFiles } = await build({
  stdin: { contents: "export { parse } from 'graphql/language/parser.mjs';", resolveDir: ROOT },
  bundle: true, write: false, minify: true, format: 'iife', globalName: 'graphqlJs', platform: 'browser', target: 'es2020', charset: 'ascii', legalComments: 'none',
  define: { 'process.env.NODE_ENV': '"production"' },
});
const text = `// Made by scripts/graphql-page.mjs from graphql ${version} (MIT, Copyright (c) GraphQL Contributors). Do not edit.\n`
  + `/** Page source: declares \`graphqlJs\`, whose \`parse\` is graphql-js's. */\nexport const GRAPHQL_PARSE_SOURCE = ${JSON.stringify(outputFiles[0].text.trim())};\n`;

if (process.argv.includes('--check')) {
  if (readFileSync(FILE, 'utf8') !== text) { console.error('graphql-parse.generated.ts is out of date: run node scripts/graphql-page.mjs'); process.exit(1); }
} else writeFileSync(FILE, text);
