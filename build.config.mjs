import { fileURLToPath } from 'node:url';
import { build } from 'rolldown';

const cwd = fileURLToPath(new URL('.', import.meta.url));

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
  output: { file: 'dist/client.js', format: 'iife', exports: 'none' },
});
