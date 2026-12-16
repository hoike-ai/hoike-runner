import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// The runner stands alone: it runs on a laptop or in a customer's network, with no Hoʻike beside it. So nothing in this package may import Hoʻike's `src/`, and
// every package it uses is one its own package.json names (which is also what keeps a database or storage client from arriving through the root's node_modules).
// The exported package ships one bundle (scripts/bundle.mjs), so there a library the bundle holds is only a dev dependency: src may import it, and nothing else that is one.

const PACKAGE = join(import.meta.dirname, '..');

interface Manifest { name: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }

const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  if (e.name === 'node_modules' || e.name === 'dist') return [];
  const p = join(dir, e.name);
  return e.isDirectory() ? sources(p) : /\.(ts|mts|js|mjs)$/.test(e.name) ? [p] : [];
});

/** Every module a file names: imports, exports, `import()` (types too), `require`, and vitest's mocks. */
function specifiers(file: string): string[] {
  const out: string[] = [];
  const add = (n: ts.Node | undefined): void => { if (n !== undefined && ts.isStringLiteralLike(n)) out.push(n.text); };
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) add(n.moduleSpecifier);
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument)) add(n.argument.literal);
    else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || /^(require(\.resolve)?|vi\.(do)?(un)?mock|vi\.import(Actual|Mock))$/i.test(n.expression.getText()))) add(n.arguments[0]);
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true));
  return out;
}

/** The packages the bundle script really puts inside the bundle: it is run, and the list it writes beside the bundle is read. One marked external is not in it. */
function inlined(root: string): Set<string> {
  if (!existsSync(join(root, 'scripts/bundle.mjs'))) return new Set();
  const out = mkdtempSync(join(tmpdir(), 'runner-bundle-'));
  try {
    execFileSync(process.execPath, [join(root, 'scripts/bundle.mjs'), '--out', out], { cwd: root, stdio: 'pipe' });
    return new Set([...readFileSync(join(out, 'THIRD_PARTY_LICENSES.txt'), 'utf8').matchAll(/^== (\S+)@[^@\s]+ \(/gm)].map((m) => m[1]!));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function offences(root: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest;
  const shipped = new Set(Object.keys(manifest.dependencies ?? {}));
  const dev = new Set(Object.keys(manifest.devDependencies ?? {}));
  const out: string[] = [];
  let bundled: Set<string> | undefined; // built only when src imports a dev dependency
  for (const file of sources(root)) {
    const rel = relative(root, file);
    // Tests, and the build tools in scripts/ (the bundle), may use what is only installed to develop the runner.
    const isTest = /\.(test|testkit|setup)\.ts$|(^|\/)test-?kit\.ts$|^vitest\.config\.ts$/.test(rel) || rel.startsWith('scripts/');
    for (const spec of specifiers(file)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.') || isAbsolute(spec)) {
        if (relative(root, resolve(dirname(file), spec)).startsWith('..')) out.push(`${rel} imports ${spec}, outside the package`);
        continue;
      }
      const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
      if (!shipped.has(name) && !(dev.has(name) && (isTest || (bundled ??= inlined(root)).has(name)))) out.push(`${rel} imports ${spec}, which package.json does not name`);
    }
  }
  return out;
}

describe('the runner package\'s boundary', () => {
  it('imports nothing from Hoʻike\'s src/, and only packages it names', { timeout: 30_000 }, () => {
    expect(sources(join(PACKAGE, 'src')).length).toBeGreaterThan(100); // it looks at the engine, not at an empty directory
    expect(offences(PACKAGE)).toEqual([]);
  });

  it('finds an import of src/ in every form, and a package nobody named', () => {
    const root = mkdtempSync(join(tmpdir(), 'runner-boundary-'));
    try {
      const plant = (rel: string, text: string): void => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
      plant('package.json', JSON.stringify({ name: 'planted', dependencies: { zod: '1' }, devDependencies: { vitest: '1' } }));
      plant('src/steps/ok.ts', "import { z } from 'zod';\nimport { readFileSync } from 'node:fs';\nimport type { A } from '../core/a.js';\n// import x from '../../../../src/db/pool.js'\n");
      plant('src/ok.test.ts', "import { it } from 'vitest';\n");
      plant('src/static.ts', "import type { P } from '../../../src/db/pool.js';\n");
      plant('src/reexport.ts', "export * from '../../../src/live/types.js';\n");
      plant('src/dynamic.ts', "export const m = () => import('../../../src/server/app.js');\n");
      plant('src/typed.ts', "export type M = import('../../../src/server/app.js').App;\n");
      plant('src/mock.test.ts', "vi.mock('../../../src/server/origin.js');\n");
      plant('src/pg.ts', "import pg from 'pg';\n");
      plant('src/dev.ts', "import { it } from 'vitest';\n");
      expect(offences(root).map((o) => o.split(' ')[0]).sort()).toEqual(['src/dev.ts', 'src/dynamic.ts', 'src/mock.test.ts', 'src/pg.ts', 'src/reexport.ts', 'src/static.ts', 'src/typed.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows a dev dependency in src only when the bundle script puts it inside the bundle', { timeout: 30_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), 'runner-boundary-'));
    try {
      const plant = (rel: string, text: string): void => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); };
      const library = (name: string): void => {
        plant(`node_modules/${name}/package.json`, JSON.stringify({ name, version: '1.0.0', type: 'module', main: 'index.js' }));
        plant(`node_modules/${name}/index.js`, 'export const x = 1;\n');
        plant(`node_modules/${name}/LICENSE`, 'planted\n');
      };
      // axe-core is one the real bundle script marks external; unused is one nothing the bundle starts from imports.
      plant('package.json', JSON.stringify({ name: 'planted', version: '1.0.0', devDependencies: { zod: '1', 'axe-core': '1', unused: '1', esbuild: '1' } }));
      for (const name of ['zod', 'axe-core', 'unused']) library(name);
      plant('src/bin/hoike-runner.ts', "import '../inlined.js';\nimport '../external.js';\n");
      plant('src/inlined.ts', "import { x } from 'zod';\nconsole.log(x);\n");
      plant('src/external.ts', "import { x } from 'axe-core';\nconsole.log(x);\n");
      plant('src/unused.ts', "import { x } from 'unused';\n");
      mkdirSync(join(root, 'scripts'));
      copyFileSync(join(PACKAGE, 'scripts/bundle.mjs'), join(root, 'scripts/bundle.mjs'));
      symlinkSync(dirname(createRequire(import.meta.url).resolve('esbuild/package.json')), join(root, 'node_modules/esbuild'), 'dir');
      expect(offences(root).map((o) => o.split(' ')[0]).sort()).toEqual(['src/external.ts', 'src/unused.ts']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
