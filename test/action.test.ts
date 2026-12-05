import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

process.env.NINETWOS_ACTION_NO_AUTORUN = '1';
const { runAction } = await import('../src/action.js');
const { startMockApi } = await import('./helpers/mock-api.js');
const { cleanup, makeWorkspace, SAMPLE_FILE } = await import('./helpers/workspace.js');

function parseGithubOutput(path: string): Record<string, string> {
  const text = readFileSync(path, 'utf8');
  const output: Record<string, string> = {};
  const pattern = /^([^<\n]+)<<([^\n]+)\n([\s\S]*?)\n\2$/gm;
  for (const match of text.matchAll(pattern)) {
    output[match[1]!] = match[3]!;
  }
  return output;
}

test('GitHub Action adapter writes outputs, findings JSON, SARIF, and step summary', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  const githubOutput = join(workspace, 'github-output.txt');
  const stepSummary = join(workspace, 'step-summary.md');
  writeFileSync(githubOutput, '');
  writeFileSync(stepSummary, '');
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env: NodeJS.ProcessEnv = {
    NINETWOS_ACTION_NO_AUTORUN: '1',
    GITHUB_WORKSPACE: workspace,
    GITHUB_REPOSITORY: 'acme/widgets',
    GITHUB_WORKFLOW: 'CI',
    GITHUB_RUN_ID: 'run-action-1',
    GITHUB_JOB: 'security',
    GITHUB_OUTPUT: githubOutput,
    GITHUB_STEP_SUMMARY: stepSummary,
    'INPUT_MODEL': 'zuv-test',
    'INPUT_PATHS': 'src/a.ts',
    'INPUT_API-KEY': 'ntw_test_secret_key_1234567890',
    'INPUT_BASE-URL': api.url,
    'INPUT_OUTPUT-DIR': '.ninetwos',
    'INPUT_SUGGESTIONS': 'true',
    'INPUT_RECONCILE-USAGE': 'true',
  };
  const exitCode = await runAction(env);
  assert.equal(exitCode, 0);
  const output = parseGithubOutput(githubOutput);
  assert.equal(output.status, 'completed');
  assert.equal(output['gate-decision'], 'advisory');
  assert.ok(output['operation-id']?.startsWith('ninetwos_op_'));
  assert.ok(output['idempotency-key']?.startsWith('ninetwos-ci-'));
  assert.ok(output['findings-file'] && existsSync(output['findings-file']));
  assert.ok(output['sarif-file'] && existsSync(output['sarif-file']));
  const findings = JSON.parse(output['findings-json']!);
  assert.equal(findings.findings.length, 1);
  assert.equal(findings.budget.estimated_max_cost.hard_limit, false);
  assert.match(readFileSync(stepSummary, 'utf8'), /NineTwo's security analysis/);
});

test('GitHub Action untrusted default skips before any network call', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  const githubOutput = join(workspace, 'github-output.txt');
  writeFileSync(githubOutput, '');
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env: NodeJS.ProcessEnv = {
    NINETWOS_ACTION_NO_AUTORUN: '1',
    GITHUB_WORKSPACE: workspace,
    GITHUB_REPOSITORY: 'acme/widgets',
    GITHUB_WORKFLOW: 'CI',
    GITHUB_RUN_ID: 'run-action-2',
    GITHUB_JOB: 'security',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_OUTPUT: githubOutput,
    'INPUT_MODEL': 'zuv-test',
    'INPUT_PATHS': 'src/a.ts',
    'INPUT_API-KEY': 'ntw_test_secret_key_1234567890',
    'INPUT_BASE-URL': api.url,
  };
  const event = {
    pull_request: {
      head: { repo: { full_name: 'attacker/fork', fork: true } },
      base: { repo: { full_name: 'acme/widgets' } },
    },
  };
  const exitCode = await runAction(env);
  assert.equal(exitCode, 0);
  assert.equal(api.state.requests.length, 0);
  const output = parseGithubOutput(githubOutput);
  assert.equal(output.status, 'skipped');
  assert.equal(output['gate-decision'], 'skipped');
});
