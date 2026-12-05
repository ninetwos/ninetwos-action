import { chmodSync } from 'node:fs';
import { build } from 'esbuild';

await build({
  entryPoints: ['src/action.ts'],
  outfile: 'dist/action.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['@napi-rs/keyring'],
  legalComments: 'eof',
  sourcemap: false,
  logLevel: 'info',
});

chmodSync('dist/action.js', 0o755);
try {
  chmodSync('dist/cli.js', 0o755);
} catch {
  // tsc may not have emitted cli.js in a partial build.
}
