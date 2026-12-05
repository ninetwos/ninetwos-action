#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { startMockApi, parseGithubOutput } from '../test-built/helpers/mock-api.mjs';

const root = process.cwd();
const depsDir = resolve(root, '.ninetwos-deps');
const pathsFile = join(depsDir, 'paths.json');
let sdkTarball = process.env.NINETWOS_SDK_TARBALL;
let cliTarball = process.env.NINETWOS_CLI_TARBALL;
if ((!sdkTarball || !cliTarball) && existsSync(pathsFile)) {
  const paths = JSON.parse(readFileSync(pathsFile, 'utf8'));
  sdkTarball ??= paths.sdkTarball;
  cliTarball ??= paths.cliTarball;
}
if (!sdkTarball || !cliTarball) {
  throw new Error(
    'Set NINETWOS_SDK_TARBALL and NINETWOS_CLI_TARBALL, or run npm run setup:local first.',
  );
}
for (const [label, tarball] of [
  ['sdk', sdkTarball],
  ['cli', cliTarball],
]) {
  if (!existsSync(tarball)) throw new Error(`Missing local dependency tarball: ${tarball}`);
  const filename = basename(tarball);
  if (!filename.startsWith(`ninetwos--${label}-`) || !filename.endsWith('.tgz')) {
    throw new Error(`Unexpected ${label} tarball name: ${filename}`);
  }
}

const temp = mkdtempSync(join(tmpdir(), 'ninetwos-action-pack-'));
const packDir = join(temp, 'pack');
const consumer = join(temp, 'consumer');
mkdirSync(packDir, { recursive: true });
mkdirSync(consumer, { recursive: true });

try {
  execFileSync('npm', ['pack', '--pack-destination', packDir, '--ignore-scripts'], {
    cwd: root,
    stdio: 'inherit',
  });
  const actionTarball = readdirSync(packDir)
    .filter((entry) => entry.endsWith('.tgz'))
    .map((entry) => join(packDir, entry))
    .find((entry) => entry.includes('ninetwos-action'));
  if (!actionTarball) throw new Error('npm pack did not produce the action tarball.');

  writeFileSync(join(consumer, 'package.json'), '{"name":"ninetwos-action-clean-install","private":true}\n');
  execFileSync(
    'npm',
    [
      'install',
      '--no-save',
      '--omit=optional',
      '--ignore-scripts',
      '--no-package-lock',
      sdkTarball,
      cliTarball,
      actionTarball,
    ],
    { cwd: consumer, stdio: 'inherit' },
  );

  const installed = join(consumer, 'node_modules/@ninetwos/action');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  if (manifest.name !== '@ninetwos/action') throw new Error('Installed action package name changed.');
  if (manifest.version !== '0.1.0-pre.0') throw new Error('Installed action version mismatch.');
  if (manifest.bin?.['ninetwos-ci'] !== './dist/cli.js') {
    throw new Error('Installed action lost its ninetwos-ci executable.');
  }
  if (manifest.dependencies['@ninetwos-/sdk'] !== '0.1.0-pre.0') {
    throw new Error('Installed action lost its intended SDK dependency.');
  }
  if (manifest.dependencies['@ninetwos-/cli'] !== '0.1.0-pre.0') {
    throw new Error('Installed action lost its intended CLI dependency.');
  }
  const sdkManifest = JSON.parse(
    readFileSync(join(consumer, 'node_modules/@ninetwos-/sdk/package.json'), 'utf8'),
  );
  const cliManifest = JSON.parse(
    readFileSync(join(consumer, 'node_modules/@ninetwos-/cli/package.json'), 'utf8'),
  );
  if (sdkManifest.name !== '@ninetwos-/sdk' || sdkManifest.version !== '0.1.0-pre.0') {
    throw new Error('Installed SDK package identity mismatch.');
  }
  if (cliManifest.name !== '@ninetwos-/cli' || cliManifest.version !== '0.1.0-pre.0') {
    throw new Error('Installed CLI package identity mismatch.');
  }
  if (
    cliManifest.bin?.ninetwos !== './dist/cli.js' ||
    cliManifest.bin?.['ninetwos-cli'] !== './dist/cli.js'
  ) {
    throw new Error('Installed CLI executable names changed.');
  }
  if (!existsSync(join(installed, 'dist/action.js'))) {
    throw new Error('Installed action is missing dist/action.js.');
  }
  const actionYml = readFileSync(join(installed, 'action.yml'), 'utf8');
  if (!actionYml.includes("main: 'dist/action.js'")) {
    throw new Error('Installed action metadata does not reference the bundled action.');
  }

  const api = await startMockApi();
  try {
    const workspace = join(temp, 'workspace');
    mkdirSync(join(workspace, 'src'), { recursive: true });
    writeFileSync(join(workspace, 'src/a.ts'), 'const query = "SELECT " + userInput;\n');
    const cli = join(installed, 'dist/cli.js');
    const cliResult = await execFileAsync(
      process.execPath,
      [cli, '--model', 'zuv-test', '--run-id', 'pack-run', '--file', 'src/a.ts'],
      {
        cwd: workspace,
        env: {
          ...process.env,
          GITHUB_WORKSPACE: workspace,
          CI_WORKSPACE: workspace,
          CI_TRUSTED: 'true',
          NINETWOS_CLI_NO_AUTORUN: '0',
          NINETWOS_API_KEY: 'ntw_test_secret_key_1234567890',
          NINETWOS_BASE_URL: api.url,
          CI_REPOSITORY: 'acme/widgets',
          CI_WORKFLOW: 'ci.yml',
          CI_RUN_ID: 'pack-run',
          CI_JOB_ID: 'security',
        },
        encoding: 'utf8',
      },
    );
    const document = JSON.parse(cliResult.stdout);
    if (document.status !== 'completed' || document.findings.length !== 1) {
      throw new Error('Installed generic CLI did not produce the expected findings.');
    }

    const outputFile = join(workspace, 'github-output.txt');
    writeFileSync(outputFile, '');
    const actionResult = await execFileAsync(process.execPath, [join(installed, 'dist/action.js')], {
      cwd: workspace,
      env: {
        ...process.env,
        GITHUB_WORKSPACE: workspace,
        CI_WORKSPACE: workspace,
        CI_TRUSTED: 'true',
        NINETWOS_ACTION_NO_AUTORUN: '0',
        GITHUB_REPOSITORY: 'acme/widgets',
        GITHUB_WORKFLOW: 'CI',
        GITHUB_RUN_ID: 'pack-action-run',
        GITHUB_JOB: 'security',
        GITHUB_OUTPUT: outputFile,
        'INPUT_MODEL': 'zuv-test',
        'INPUT_PATHS': 'src/a.ts',
        'INPUT_API-KEY': 'ntw_test_secret_key_1234567890',
        'INPUT_BASE-URL': api.url,
        'INPUT_OUTPUT-DIR': '.ninetwos-pack',
      },
      encoding: 'utf8',
    });
    if (actionResult.stdout.includes('::error')) {
      throw new Error(`Installed action emitted an error: ${actionResult.stdout}`);
    }
    const output = parseGithubOutput(readFileSync(outputFile, 'utf8'));
    if (output.status !== 'completed' || output['gate-decision'] !== 'advisory') {
      throw new Error('Installed action did not write the expected GitHub outputs.');
    }
    if (!existsSync(join(workspace, '.ninetwos-pack/findings.sarif'))) {
      throw new Error('Installed action did not write SARIF.');
    }
  } finally {
    await api.close();
  }

  const installedText = readFileSync(join(installed, 'package.json'), 'utf8');
  if (/\/Users\/|\/private\/var\/folders\//.test(installedText)) {
    throw new Error('Installed package manifest contains a machine-specific path.');
  }
  console.log('Clean pack/install test passed for SDK, CLI, generic CLI, and bundled action.');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
