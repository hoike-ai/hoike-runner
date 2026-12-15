// Points this package's `exports` at its compiled `dist/` instead of `src/`, in place. In the repo they name the TypeScript, so a test, a script and the type check always see
// the source and never a stale build; an image runs plain node, so its Dockerfile runs this after the build. What they become is `publishConfig.exports`, which is also what
// `pnpm pack` publishes.
import { readFileSync, writeFileSync } from 'node:fs';

const file = new URL('../package.json', import.meta.url);
const manifest = JSON.parse(readFileSync(file, 'utf8'));
manifest.exports = manifest.publishConfig.exports;
writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
