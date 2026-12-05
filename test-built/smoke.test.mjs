import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startMockApi, parseGithubOutput } from './helpers/mock-api.mjs';

const root = process.cwd();
const API_KEY = 'ntw_test_secret_key_1234567890';

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), 'ninetwos-action-built-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src/a.ts'), 'const query = "SELECT " + userInput;\n');
  return dir;
}

test('built generic CLI works offline and writes JSON/SARIF', async (t) => {
  const api = await startMockApi();
  const dir = workspace();
  t.after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const result = await execFileAsync(
    process.execPath,
    [
      resolve(root, 'dist/cli.js'),
      '--model',
      'zuv-test',
      '--run-id',
      'built-run',
      '--file',
      'src/a.ts',
      '--output',
      'json',
    ],
    {
      cwd: dir,
      env: {
        ...process.env,
        // GitHub Actions sets GITHUB_WORKSPACE to the repository checkout.
        // Pin both workspace variables to the temporary fixture so this test
        // is hermetic regardless of the caller's CI environment.
        GITHUB_WORKSPACE: dir,
        CI_WORKSPACE: dir,
        CI_TRUSTED: 'true',
        NINETWOS_CLI_NO_AUTORUN: '0',
        NINETWOS_API_KEY: API_KEY,
        NINETWOS_BASE_URL: api.url,
        CI_REPOSITORY: 'acme/widgets',
        CI_WORKFLOW: 'ci.yml',
        CI_RUN_ID: 'built-run',
        CI_JOB_ID: 'security',
      },
      encoding: 'utf8',
    },
  );
  const document = JSON.parse(result.stdout);
  assert.equal(document.status, 'completed');
  assert.equal(document.findings.length, 1);
  assert.equal(document.operation.idempotency_key.startsWith('ninetwos-ci-'), true);
  assert.ok(existsSync(join(dir, '.ninetwos/findings.json')));
  assert.ok(existsSync(join(dir, '.ninetwos/findings.sarif')));
  const sarif = JSON.parse(readFileSync(join(dir, '.ninetwos/findings.sarif'), 'utf8'));
  assert.equal(sarif.version, '2.1.0');
});

test('bundled action runs standalone without node_modules and writes GitHub outputs', async (t) => {
  const api = await startMockApi();
  const dir = workspace();
  const runtime = mkdtempSync(join(tmpdir(), 'ninetwos-action-runtime-'));
  const bundle = join(runtime, 'action.js');
  copyFileSync(resolve(root, 'dist/action.js'), bundle);
  const outputFile = join(dir, 'github-output.txt');
  const summaryFile = join(dir, 'summary.md');
  writeFileSync(outputFile, '');
  writeFileSync(summaryFile, '');
  t.after(async () => {
    await api.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  });
  const result = await execFileAsync(process.execPath, [bundle], {
    cwd: dir,
    env: {
      ...process.env,
      GITHUB_WORKSPACE: dir,
      CI_WORKSPACE: dir,
      CI_TRUSTED: 'true',
      NINETWOS_ACTION_NO_AUTORUN: '0',
      GITHUB_REPOSITORY: 'acme/widgets',
      GITHUB_WORKFLOW: 'CI',
      GITHUB_RUN_ID: 'built-action-run',
      GITHUB_JOB: 'security',
      GITHUB_OUTPUT: outputFile,
      GITHUB_STEP_SUMMARY: summaryFile,
      'INPUT_MODEL': 'zuv-test',
      'INPUT_PATHS': 'src/a.ts',
      'INPUT_API-KEY': API_KEY,
      'INPUT_BASE-URL': api.url,
      'INPUT_OUTPUT-DIR': '.ninetwos',
    },
    encoding: 'utf8',
  });
  assert.equal(result.stderr, '');
  const output = parseGithubOutput(readFileSync(outputFile, 'utf8'));
  assert.equal(output.status, 'completed');
  assert.equal(output['gate-decision'], 'advisory');
  assert.ok(output['operation-id']);
  assert.ok(output['idempotency-key']);
  assert.ok(output['sarif-file'] && existsSync(output['sarif-file']));
  assert.match(readFileSync(summaryFile, 'utf8'), /NineTwo's/);
});

test('bundled action ships third-party license notices', () => {
  assert.ok(existsSync('dist/THIRD_PARTY_NOTICES.md'));
  const bundle = readFileSync('dist/action.js', 'utf8');
  assert.match(bundle, /NineTwo's-ACTION-THIRD-PARTY-NOTICES/);
  assert.match(bundle, /BSD 3-Clause License/);
});
