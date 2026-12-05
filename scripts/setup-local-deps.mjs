#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { resolve } from 'node:path';

const SDK_COMMIT = '8d8b479111dfb8dca7d8a826f85305c63dfd3279';
const CLI_COMMIT = 'a8ccb0fb71b7d4931d50a647ff2aa689efa1a3b1';
const expectedPackages = {
  SDK: '@ninetwos-/sdk',
  CLI: '@ninetwos-/cli',
};
const root = process.cwd();
const depsDir = resolve(root, '.ninetwos-deps');
mkdirSync(depsDir, { recursive: true });

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function verifyCommit(dir, expected, label) {
  if (process.env.NINETWOS_SKIP_SOURCE_VERIFY === '1') return;
  if (!existsSync(resolve(dir, '.git'))) {
    throw new Error(`${label} source is not a git checkout: ${dir}`);
  }
  const actual = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (actual !== expected) {
    throw new Error(`${label} source must be at ${expected}; found ${actual}.`);
  }
}

function pack(sourceDir, label) {
  const manifest = JSON.parse(readFileSync(resolve(sourceDir, 'package.json'), 'utf8'));
  const expectedName = expectedPackages[label];
  if (manifest.name !== expectedName) {
    throw new Error(`${label} source package must be named ${expectedName}; found ${manifest.name}.`);
  }
  const tarball = resolve(
    depsDir,
    `ninetwos--${label.toLowerCase()}-${manifest.version}.tgz`,
  );
  execFileSync('npm', ['pack', sourceDir, '--pack-destination', depsDir, '--ignore-scripts'], {
    stdio: 'inherit',
  });
  if (!existsSync(tarball)) {
    throw new Error(`Expected ${label} tarball was not created: ${tarball}`);
  }
  return tarball;
}

function buildInCopy(sourceDir, label, localSdkTarball) {
  if (existsSync(resolve(sourceDir, 'dist/index.js'))) return sourceDir;
  const temp = mkdtempSync(resolve(depsDir, `${label}-build-`));
  cpSync(sourceDir, temp, {
    recursive: true,
    filter: (source) => !source.includes('/node_modules') && !source.includes('/.git'),
  });
  const devDeps = [
    'typescript@5.9.3',
    'tsx@4.23.15',
    '@types/node@22.19.1',
    ...(localSdkTarball ? [localSdkTarball] : []),
  ];
  execFileSync(
    'npm',
    ['install', '--no-save', '--ignore-scripts', '--no-package-lock', ...devDeps],
    { cwd: temp, stdio: 'inherit' },
  );
  execFileSync('npm', ['run', 'build'], { cwd: temp, stdio: 'inherit' });
  return temp;
}

const sdkDir = arg('--sdk-dir') ?? process.env.NINETWOS_SDK_DIR;
const cliDir = arg('--cli-dir') ?? process.env.NINETWOS_CLI_DIR;
let sdkTarball = arg('--sdk-tarball') ?? process.env.NINETWOS_SDK_TARBALL;
let cliTarball = arg('--cli-tarball') ?? process.env.NINETWOS_CLI_TARBALL;

if (!sdkTarball) {
  if (!sdkDir) throw new Error('Set NINETWOS_SDK_DIR or NINETWOS_SDK_TARBALL.');
  verifyCommit(sdkDir, SDK_COMMIT, 'SDK');
  sdkTarball = pack(buildInCopy(sdkDir, 'sdk'), 'SDK');
}
if (!cliTarball) {
  if (!cliDir) throw new Error('Set NINETWOS_CLI_DIR or NINETWOS_CLI_TARBALL.');
  verifyCommit(cliDir, CLI_COMMIT, 'CLI');
  cliTarball = pack(buildInCopy(cliDir, 'cli', sdkTarball), 'CLI');
}

const packageJson = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const localPackages = new Set(Object.values(expectedPackages));
const registryDeps = [
  ...Object.entries(packageJson.dependencies)
    .filter(([name]) => !localPackages.has(name))
    .map(([name, version]) => `${name}@${version}`),
  ...Object.entries(packageJson.devDependencies).map(([name, version]) => `${name}@${version}`),
];

execFileSync(
  'npm',
  [
    'install',
    '--no-save',
    '--ignore-scripts',
    '--no-package-lock',
    sdkTarball,
    cliTarball,
    ...registryDeps,
  ],
  { cwd: root, stdio: 'inherit' },
);

writeFileSync(
  resolve(depsDir, 'paths.json'),
  `${JSON.stringify({ sdkTarball, cliTarball }, null, 2)}\n`,
  'utf8',
);
console.log('Local SDK/CLI dependencies installed without modifying their sources.');
