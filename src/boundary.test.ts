import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

// The runner stands alone: it runs on a laptop or in a customer's network, with no Hoʻike beside it. So nothing in this package may import Hoʻike's `src/`, and
// every package it uses is one its own package.json names (which is also what keeps a database or storage client from arriving through the root's node_modules).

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

function offences(root: string): string[] {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest;
  const shipped = new Set(Object.keys(manifest.dependencies ?? {}));
  const dev = new Set(Object.keys(manifest.devDependencies ?? {}));
  const out: string[] = [];
  for (const file of sources(root)) {
    const rel = relative(root, file);
    const isTest = /\.(test|testkit|setup)\.ts$|(^|\/)test-?kit\.ts$|^vitest\.config\.ts$/.test(rel);
    for (const spec of specifiers(file)) {
      if (spec.startsWith('node:')) continue;
      if (spec.startsWith('.') || isAbsolute(spec)) {
        if (relative(root, resolve(dirname(file), spec)).startsWith('..')) out.push(`${rel} imports ${spec}, outside the package`);
        continue;
      }
      const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
      if (!shipped.has(name) && !(isTest && dev.has(name))) out.push(`${rel} imports ${spec}, which package.json does not name`);
    }
  }
  return out;
}

describe('the runner package\'s boundary', () => {
  it('imports nothing from Hoʻike\'s src/, and only packages it names', () => {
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
});
