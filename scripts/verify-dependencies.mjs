#!/usr/bin/env node
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = process.cwd();
const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const expected = {
  '@ninetwos-/sdk': '0.1.0-pre.0',
  '@ninetwos-/cli': '0.1.0-pre.0',
  diff: '8.0.4',
};
const allowedLicenses = new Set([
  'MIT',
  'Apache-2.0',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
  '0BSD',
  'AFL-2.1',
  'GPL-2.0-or-later',
  'CC0-1.0',
  'Unlicense',
  'BlueOak-1.0.0',
]);
const failures = [];
const checked = [];
const seen = new Set();

function fail(message) {
  failures.push(message);
}

function packagePath(name) {
  return resolve(root, 'node_modules', ...name.split('/'));
}

function licenseOf(manifest) {
  if (typeof manifest.license === 'string') return manifest.license;
  if (manifest.license && typeof manifest.license === 'object' && manifest.license.type) {
    return manifest.license.type;
  }
  if (Array.isArray(manifest.licenses)) {
    return manifest.licenses.map((entry) => entry.type ?? entry).join(' OR ');
  }
  return undefined;
}

function licenseAccepted(license) {
  if (!license) return false;
  return license
    .replace(/[()]/g, '')
    .split(/\s+OR\s+|\s+AND\s+/i)
    .some((part) => allowedLicenses.has(part.trim()));
}

function verifyPackage(name, requiredVersion, optional = false) {
  const key = `${name}@${requiredVersion ?? '*'}`;
  if (seen.has(key)) return;
  seen.add(key);
  const dir = packagePath(name);
  if (!existsSync(dir)) {
    if (!optional) fail(`Missing installed dependency ${name}.`);
    return;
  }
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  if (requiredVersion && manifest.version !== requiredVersion) {
    fail(`${name} version ${manifest.version} does not match ${requiredVersion}.`);
  }
  const license = licenseOf(manifest);
  if (!licenseAccepted(license)) {
    fail(`${name}@${manifest.version} has unapproved or missing license: ${license ?? 'none'}.`);
  }
  checked.push({ name, version: manifest.version, license });
  for (const [child, version] of Object.entries(manifest.dependencies ?? {})) {
    verifyPackage(child, child.startsWith('@ninetwos-/') ? version : undefined);
  }
  for (const [child, version] of Object.entries(manifest.optionalDependencies ?? {})) {
    verifyPackage(child, child.startsWith('@ninetwos-/') ? version : undefined, true);
  }
}

for (const [name, version] of Object.entries(expected)) {
  if (packageJson.dependencies?.[name] !== version) {
    fail(`package.json must declare ${name}@${version} as an intended release dependency.`);
  }
}
for (const name of Object.keys(packageJson.dependencies ?? {})) {
  if (!(name in expected)) fail(`Unexpected runtime dependency: ${name}.`);
}
for (const [name, version] of Object.entries(packageJson.devDependencies ?? {})) {
  verifyPackage(name, version);
}
for (const [name, version] of Object.entries(expected)) {
  verifyPackage(name, version);
}

const sdkManifest = JSON.parse(
  readFileSync(resolve(root, 'node_modules/@ninetwos-/sdk/package.json'), 'utf8'),
);
if (sdkManifest.name !== '@ninetwos-/sdk') {
  fail('The installed SDK package name must be @ninetwos-/sdk.');
}
if (Object.keys(sdkManifest.dependencies ?? {}).length !== 0) {
  fail('The SDK must remain dependency-free at runtime.');
}
const cliManifest = JSON.parse(
  readFileSync(resolve(root, 'node_modules/@ninetwos-/cli/package.json'), 'utf8'),
);
if (cliManifest.name !== '@ninetwos-/cli') {
  fail('The installed CLI package name must be @ninetwos-/cli.');
}
if (cliManifest.dependencies?.['@ninetwos-/sdk'] !== expected['@ninetwos-/sdk']) {
  fail('The CLI must declare the intended SDK release dependency.');
}
if (
  cliManifest.bin?.ninetwos !== './dist/cli.js' ||
  cliManifest.bin?.['ninetwos-cli'] !== './dist/cli.js'
) {
  fail('The CLI must preserve the ninetwos and ninetwos-cli executables.');
}
if (packageJson.name !== '@ninetwos/action') {
  fail('The action package name must remain @ninetwos/action.');
}
if (packageJson.bin?.['ninetwos-ci'] !== './dist/cli.js') {
  fail('The action must preserve the ninetwos-ci executable.');
}

const forbiddenPatterns = [
  /\/Users\/[A-Za-z0-9._-]+/,
  /\/private\/var\/folders\//,
  /de-06-action/,
  /de-04-sdk/,
  /de-06-cli-source/,
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
];
const scanRoots = [
  'package.json',
  'action.yml',
  'README.md',
  'SECURITY.md',
  'src',
  'scripts',
  'test',
  'docs',
  '.github',
  'dist',
];
function scan(path) {
  if (!existsSync(path)) return;
  if (path.endsWith('scripts/verify-dependencies.mjs')) return;
  const stat = statSync(path);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) {
      if (entry === 'node_modules' || entry === '.git') continue;
      scan(join(path, entry));
    }
    return;
  }
  if (stat.size > 2_000_000) return;
  const text = readFileSync(path, 'utf8');
  for (const pattern of forbiddenPatterns) {
    if (pattern.test(text)) fail(`${path} contains forbidden machine-specific or credential material: ${pattern}`);
  }
}
for (const entry of scanRoots) scan(resolve(root, entry));

const action = readFileSync(resolve(root, 'action.yml'), 'utf8');
const bundle = resolve(root, 'dist/action.js');
if (!existsSync(bundle)) {
  fail('dist/action.js is missing. Run npm run build.');
} else {
  const text = readFileSync(bundle, 'utf8');
  if (text.length < 10_000) fail('dist/action.js is unexpectedly small.');
  for (const forbidden of ['child_process', 'execSync', 'spawnSync', 'execFileSync']) {
    if (text.includes(forbidden)) fail(`Action bundle must not contain shell execution primitive: ${forbidden}`);
  }
}
if (!action.includes("using: 'node24'")) fail('action.yml must use the Node 24 runtime.');
if (!action.includes("main: 'dist/action.js'")) fail('action.yml must point at dist/action.js.');

const report = {
  status: failures.length === 0 ? 'ok' : 'failed',
  intended_dependencies: expected,
  checked,
  failures,
};
console.log(JSON.stringify(report, null, 2));
if (failures.length > 0) process.exitCode = 1;
