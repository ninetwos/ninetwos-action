#!/usr/bin/env node
/**
 * Normalize the three public SDK error strings in the installed dependency
 * before esbuild bundles it. Published SDK 0.1.0 predates the NineTwo's
 * branding pass; the Action's reviewed runtime uses the corrected wording.
 *
 * The script is idempotent and fails closed if the expected dependency source
 * changes, so a future SDK upgrade cannot silently drop the normalization.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, 'node_modules/@ninetwos-/sdk/dist/transport/fetch-transport.js');

if (!existsSync(target)) {
  console.log('SDK bundle is not installed; skipping branding normalization.');
  process.exit(0);
}

const replacements = [
  {
    from: 'this.controller.abort(new Error(`NINETWOS SDK ${phase} timeout`));',
    to: "this.controller.abort(new Error(`NineTwo's SDK ${phase} timeout`));",
  },
  {
    from: "throw new TypeError('NINETWOS SDK requires HTTPS for non-loopback API origins to protect the API key.');",
    to: `throw new TypeError("NineTwo's SDK requires HTTPS for non-loopback API origins to protect the API key.");`,
  },
  {
    from: "throw new TypeError('NINETWOS SDK baseUrl must not contain credentials.');",
    to: `throw new TypeError("NineTwo's SDK baseUrl must not contain credentials.");`,
  },
];

let source = readFileSync(target, 'utf8');
const currentBranding = [
  "this.controller.abort(new Error(`NineTwo's SDK ${phase} timeout`));",
  "throw new TypeError('NineTwo\\'s SDK requires HTTPS for non-loopback API origins to protect the API key.');",
  "throw new TypeError('NineTwo\\'s SDK baseUrl must not contain credentials.');",
];
if (currentBranding.every((fragment) => source.includes(fragment))) {
  console.log('SDK error branding is already normalized.');
  process.exit(0);
}
let changed = false;
for (const { from, to } of replacements) {
  if (source.includes(to)) continue;
  if (!source.includes(from)) {
    throw new Error(`Expected SDK branding source was not found in ${target}`);
  }
  source = source.replace(from, to);
  changed = true;
}

if (changed) {
  writeFileSync(target, source);
  console.log('Normalized published SDK error branding for the Action bundle.');
} else {
  console.log('SDK error branding is already normalized.');
}