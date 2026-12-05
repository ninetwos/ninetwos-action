import { appendFileSync, chmodSync, copyFileSync, readFileSync } from 'node:fs';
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

// Ship and embed the required third-party license notices with the
// standalone Action artifact. This runs on every build so the notice cannot
// be lost when dist/ is regenerated.
copyFileSync('THIRD_PARTY_NOTICES.md', 'dist/THIRD_PARTY_NOTICES.md');
const notice = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8').trimEnd();
if (notice.includes('*/')) throw new Error('Third-party notice contains a comment terminator.');
const comment = `\n/*! NineTwo's-ACTION-THIRD-PARTY-NOTICES\n${notice.split('\n').map((line) => ` * ${line}`).join('\n')}\n */\n`;
appendFileSync('dist/action.js', comment, 'utf8');
console.log('Embedded third-party notices in dist/action.js');
