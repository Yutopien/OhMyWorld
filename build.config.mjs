import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

import { readFile } from 'node:fs/promises';

const cwd = fileURLToPath(new URL('.', import.meta.url));
const { name } = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));

await build({
  cwd,
  input: 'src/index.ts',
  platform: 'node',
  external: ['@deepseek-ai/dsh-storage-domain', 'zod'],
  output: { file: 'dist/host.js', format: 'esm' },
});

await build({
  cwd,
  input: 'ui/index.ts',
  platform: 'browser',
  external: ['react', 'react/jsx-runtime'],
  transform: { jsx: 'react-jsx' },
  output: {
    file: 'dist/client.js', format: 'cjs',
    banner: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory(require) {\nconst module = { exports: {} };\nconst exports = module.exports;`,
    footer: 'return module.exports;\n} });',
  },
});
