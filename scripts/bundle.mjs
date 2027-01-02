// Builds the runner a customer installs: `bin/`, a few plain JavaScript files made from src/ by esbuild, with no TypeScript at start and no build at install.
//   node scripts/bundle.mjs [--out bin]
// What the bundle holds: Hoʻike's own code, and the libraries only it uses (the MCP server, zod), cut to what is called. What stays a dependency, installed as it was
// published and read as a file at run time: axe-core (MPL-2.0: Hoʻike never changes its files), web-vitals (a script put into pages) and pngjs (loaded again by a worker).
// The capture's worker (src/capture) is an entry of its own, with the WebAssembly files it reads beside it.
// The `mcp` command's code is a file of its own, read only by that command. The licenses of what was bundled are written beside it (THIRD_PARTY_LICENSES.txt).
import { build } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const i = process.argv.indexOf('--out');
const OUT = resolve(ROOT, i < 0 ? 'bin' : process.argv[i + 1]);
export const EXTERNAL = ['axe-core', 'web-vitals', 'pngjs'];

/** Read as files by the worker, by these names (src/capture/assets.ts), and the package each comes from with any license text it has besides its own. */
const WASM = [
  { name: 'mozjpeg_dec.wasm', from: '@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm' },
  { name: 'mozjpeg_enc.wasm', from: '@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm' },
];
/** What those packages say of the code inside their WebAssembly. */
const INSIDE = { '@jsquash/jpeg': 'codec/LICENSE.codec.md' };
const WORKER = join(ROOT, 'src/capture/worker.ts');
// A package without the capture (a test plants one) has no worker to build.
const hasWorker = existsSync(WORKER);

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
const result = await build({
  entryPoints: { 'hoike-runner': join(ROOT, 'src/bin/hoike-runner.ts'), ...(hasWorker ? { 'capture-worker': WORKER } : {}) },
  outdir: OUT,
  outExtension: { '.js': '.mjs' },
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: EXTERNAL,
  // Whitespace and syntax only: names stay as they are, so a stack trace still reads.
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: 'none',
  define: { HOIKE_RUNNER_VERSION: JSON.stringify(pkg.version) },
  // An ES module has no `require`; a bundled CommonJS library may ask for one.
  banner: { js: "import { createRequire as __hoikeRequire } from 'node:module'; const require = __hoikeRequire(import.meta.url);" },
  metafile: true,
  logLevel: 'warning',
});

// The entry starts with the line that makes it a program.
const entry = join(OUT, 'hoike-runner.mjs');
const text = readFileSync(entry, 'utf8');
writeFileSync(entry, `#!/usr/bin/env node\n${text.replace(/^#!.*\n/, '')}`, { mode: 0o755 });

if (hasWorker) {
  const { resolve: find } = createRequire(join(ROOT, 'package.json'));
  for (const { name, from } of WASM) copyFileSync(find(from), join(OUT, name));
}

// Every bundled package, by the package.json nearest its files, with its license text.
const packages = new Map();
const inputs = Object.keys(result.metafile.inputs);
// graphql's code is text inside a file of ours (made by scripts/graphql-page.mjs), so esbuild does not name it. A bundle that holds that file holds graphql, and ships its license.
if (inputs.some((f) => f.endsWith('src/medium/browser/graphql-parse.generated.ts'))) inputs.push('node_modules/graphql/package.json');
for (const input of inputs) {
  const m = /^(.*node_modules\/((?:@[^/]+\/)?[^/]+))\//.exec(input);
  if (m === null) continue;
  const dir = resolve(ROOT, m[1]);
  if (packages.has(dir)) continue;
  const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
  const inside = INSIDE[meta.name];
  const more = inside === undefined ? '' : `\n\n-- ${inside}\n\n${readFileSync(join(dir, inside), 'utf8').trim()}`;
  packages.set(dir, { name: meta.name, version: meta.version, license: meta.license ?? 'see the package', text: file === undefined ? undefined : readFileSync(join(dir, file), 'utf8').trim() + more });
}
const sorted = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name));
for (const p of sorted) if (p.text === undefined) throw new Error(`${p.name} has no license file to ship with the bundle`);
writeFileSync(join(OUT, 'THIRD_PARTY_LICENSES.txt'), `The files in this folder include code from these packages, under their own licenses:\n\n${sorted.map((p) => `== ${p.name}@${p.version} (${p.license})\n\n${p.text}\n`).join('\n')}`);

const sizes = Object.entries(result.metafile.outputs).map(([f, o]) => `${basename(f)} ${(o.bytes / 1024).toFixed(0)} KB`);
console.log(`bundled into ${OUT}: ${sizes.join(', ')}; ${String(sorted.length)} packages inside (${sorted.map((p) => p.name).join(', ')})`);
if (!existsSync(entry)) process.exit(1);
