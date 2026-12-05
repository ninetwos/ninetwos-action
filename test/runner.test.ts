import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runCi } from '../src/runner.js';
import { startMockApi } from './helpers/mock-api.js';
import { cleanup, makeWorkspace, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

const API_KEY = 'ntw_test_secret_key_1234567890';

function envFor(url: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NINETWOS_API_KEY: API_KEY,
    NINETWOS_BASE_URL: url,
    CI_REPOSITORY: 'acme/widgets',
    CI_WORKFLOW: 'ci.yml',
    CI_RUN_ID: 'run-123',
    CI_JOB_ID: 'security',
    ...extra,
  };
}

function findingContent(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    summary: 'Mock review complete.',
    findings: [
      {
        severity: 'high',
        title: 'Unsafe concatenation',
        file: 'src/a.ts',
        start_line: 1,
        end_line: 1,
        confidence: 'high',
        evidence: 'The query is built from untrusted input.',
        impact: 'Injection may be possible.',
        remediation: 'Use a parameterized query.',
        fixes: [
          {
            path: 'src/a.ts',
            start_line: 1,
            end_line: 1,
            replacement: 'const query = parameterized(userInput);',
            description: 'Use a parameterized query.',
          },
        ],
        ...overrides,
      },
    ],
  });
}

test('advisory default emits structured JSON, SARIF, dynamic limits, and separated cost/settlement reports', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const config = testConfig(workspace, { reconcileUsage: true });
  const result = await runCi(config, { env: envFor(api.url) });

  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.document.advisory, true);
  assert.equal(result.document.gate.decision, 'advisory');
  assert.equal(result.document.gate.blocking, false);
  assert.equal(result.document.findings.length, 1);
  assert.equal(result.document.findings[0]?.qualified, true);
  assert.equal(result.document.findings[0]?.fixes.length, 0);
  assert.ok(result.outputFiles.findingsJson && existsSync(result.outputFiles.findingsJson));
  assert.ok(result.outputFiles.sarif && existsSync(result.outputFiles.sarif));

  const chat = api.state.chats[0];
  assert.ok(chat);
  const body = JSON.parse(chat.body) as { max_completion_tokens: number; stream: boolean };
  assert.equal(body.max_completion_tokens, 6_666);
  assert.equal(body.stream, false);

  const budget = result.document.budget;
  assert.equal(budget.estimated_max_cost.authoritative, false);
  assert.equal(budget.estimated_max_cost.hard_limit, false);
  assert.equal(budget.estimated_max_cost.amount !== null, true);
  assert.equal(budget.server_authorized_reservation.status, 'not_exposed_by_sdk');
  assert.equal(budget.server_authorized_reservation.amount, null);
  assert.equal(budget.completion_usage?.usage.total_tokens, 19);
  assert.equal(budget.actual_settled_consumption.status, 'settled');
  assert.equal(budget.actual_settled_consumption.usage?.total_tokens, 19);
  assert.equal(budget.actual_settled_consumption.derived_cost?.amount, '0.000026');
  assert.equal(budget.actual_settled_consumption.derived_cost?.authoritative, false);
  assert.equal(budget.aggregate_workflow_spending.authoritative, false);
  assert.equal(budget.aggregate_workflow_spending.hard_limit, false);
  assert.equal(budget.aggregate_workflow_spending.operation_count, 1);
  assert.equal(budget.aggregate_workflow_spending.complete_across_isolated_runners, false);
});

test('same logical operation reuses idempotency key across reruns without a second server operation', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env = envFor(api.url);
  const first = await runCi(testConfig(workspace, { runAttempt: '1' }), { env });
  const second = await runCi(testConfig(workspace, { runAttempt: '2' }), { env });
  assert.equal(first.document.operation.idempotency_key, second.document.operation.idempotency_key);
  assert.equal(first.document.operation.operation_id, second.document.operation.operation_id);
  assert.equal(api.state.chats.length, 1);
  const posts = api.state.requests.filter(
    (request) => request.method === 'POST' && request.path === '/v1/chat/completions',
  );
  assert.equal(posts.length, 2);
  assert.equal(posts[0]?.headers['idempotency-key'], posts[1]?.headers['idempotency-key']);
  assert.equal(posts[0]?.body, posts[1]?.body);
});

test('changed content and explicit nonce create new operations', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env = envFor(api.url);
  const first = await runCi(testConfig(workspace), { env });
  writeFileSync(join(workspace, 'src/a.ts'), `${SAMPLE_FILE}// changed\n`, 'utf8');
  const changed = await runCi(testConfig(workspace), { env });
  assert.notEqual(first.document.operation.idempotency_key, changed.document.operation.idempotency_key);
  assert.equal(api.state.chats.length, 2);

  const nonce = await runCi(testConfig(workspace, { nonce: 'explicit-new-op' }), { env });
  assert.notEqual(changed.document.operation.idempotency_key, nonce.document.operation.idempotency_key);
  assert.equal(api.state.chats.length, 3);
});

test('client estimate guard is labeled non-authoritative and prevents dispatch', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, { clientMaxEstimatedCost: '0.000001' }),
    { env: envFor(api.url) },
  );
  assert.equal(result.status, 'skipped');
  assert.equal(result.exitCode, 0);
  assert.equal(result.document.gate.blocking, false);
  assert.equal(api.state.chats.length, 0);
  assert.equal(result.document.budget.estimated_max_cost.hard_limit, false);
  assert.equal(result.document.budget.estimated_max_cost.client_budget.enforced, false);
  assert.match(result.document.summary, /not a hard spending limit/i);
});

test('untrusted fork PR defaults to no secret read, no dispatch, and no release blocking', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env = envFor(api.url, { GITHUB_EVENT_NAME: 'pull_request' });
  const event = {
    pull_request: {
      head: { repo: { full_name: 'attacker/fork', fork: true } },
      base: { repo: { full_name: 'acme/widgets' } },
    },
  };
  const result = await runCi(testConfig(workspace), { env, event });
  assert.equal(result.status, 'skipped');
  assert.equal(result.document.untrusted_context.untrusted, true);
  assert.equal(result.document.untrusted_context.secrets_used, false);
  assert.equal(result.document.gate.blocking, false);
  assert.equal(api.state.requests.length, 0);
});

test('untrusted analysis and secret use require separate opt-ins; untrusted gate still cannot block', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const event = {
    pull_request: {
      head: { repo: { full_name: 'attacker/fork', fork: true } },
      base: { repo: { full_name: 'acme/widgets' } },
    },
  };
  const env = envFor(api.url, { GITHUB_EVENT_NAME: 'pull_request' });
  const noSecret = await runCi(
    testConfig(workspace, { allowUntrustedAnalysis: true }),
    { env, event },
  );
  assert.equal(noSecret.status, 'skipped');
  assert.equal(api.state.requests.length, 0);

  const result = await runCi(
    testConfig(workspace, {
      allowUntrustedAnalysis: true,
      allowUntrustedSecrets: true,
      gate: 'enforce',
      failOn: 'high',
    }),
    { env, event },
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.document.gate.decision, 'skipped');
  assert.equal(result.document.gate.blocking, false);
  assert.equal(result.exitCode, 0);
});

test('secret material is redacted from summaries/findings and never written in suggested replacements', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const modelPayload = JSON.parse(
    findingContent({
      title: `Leak ${API_KEY}`,
      evidence: `The key ${API_KEY} appeared in output.`,
      fixes: [
        {
          path: 'src/a.ts',
          start_line: 1,
          end_line: 1,
          replacement: `const key = "${API_KEY}";`,
        },
      ],
    }),
  ) as { summary: string };
  modelPayload.summary = `Summary leak ${API_KEY}`;
  const api = await startMockApi({
    completionContent: JSON.stringify(modelPayload),
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, { suggestions: true, writeMode: 'patch', writePaths: ['src'] }),
    { env: envFor(api.url) },
  );
  assert.equal(result.status, 'completed');
  const serialized = JSON.stringify(result.document);
  assert.equal(serialized.includes(API_KEY), false);
  assert.match(result.document.findings[0]?.title ?? '', /\[REDACTED\]/);
  assert.match(result.document.summary, /\[REDACTED\]/);
  assert.equal(result.document.findings[0]?.fixes.length, 0);
  assert.equal(result.outputFiles.patch, undefined);
  assert.equal(readFileSync(join(workspace, 'src/a.ts'), 'utf8'), SAMPLE_FILE);
});

test('patch mode is opt-in and path-bounded; apply mode is separately opt-in', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env = envFor(api.url);
  const noSuggestions = await runCi(testConfig(workspace), { env });
  assert.equal(noSuggestions.document.findings[0]?.fixes.length, 0);
  assert.equal(noSuggestions.outputFiles.patch, undefined);

  assert.throws(
    () => testConfig(workspace, { suggestions: true, writeMode: 'patch' }),
    /write-path bound/,
  );

  const patch = await runCi(
    testConfig(workspace, { suggestions: true, writeMode: 'patch', writePaths: ['src'] }),
    { env },
  );
  assert.ok(patch.outputFiles.patch && existsSync(patch.outputFiles.patch));
  const patchText = readFileSync(patch.outputFiles.patch, 'utf8');
  assert.match(patchText, /parameterized/);
  assert.equal(readFileSync(join(workspace, 'src/a.ts'), 'utf8'), SAMPLE_FILE);

  const applied = await runCi(
    testConfig(workspace, { suggestions: true, writeMode: 'apply', writePaths: ['src'] }),
    { env },
  );
  assert.equal(applied.status, 'completed');
  assert.match(readFileSync(join(workspace, 'src/a.ts'), 'utf8'), /parameterized/);
});

test('write/PR mode is refused for untrusted contexts even with explicit opt-ins', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, {
      suggestions: true,
      writeMode: 'apply',
      writePaths: ['src'],
      allowUntrustedAnalysis: true,
      allowUntrustedSecrets: true,
    }),
    {
      env: envFor(api.url, { GITHUB_EVENT_NAME: 'pull_request' }),
      event: {
        pull_request: {
          head: { repo: { full_name: 'attacker/fork', fork: true } },
          base: { repo: { full_name: 'acme/widgets' } },
        },
      },
    },
  );
  assert.equal(result.status, 'skipped');
  assert.equal(api.state.requests.length, 0);
  assert.equal(readFileSync(join(workspace, 'src/a.ts'), 'utf8'), SAMPLE_FILE);
});

test('ambiguous post-dispatch failure recovers via same-key replay, not a new operation', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  let attempts = 0;
  const api = await startMockApi({
    onChat: () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 503,
          body: { error: { code: 'inference_outcome_unknown', message: 'outcome unknown' } },
          headers: { 'x-request-id': '11111111-1111-4111-8111-111111111111' },
        };
      }
      return undefined;
    },
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(testConfig(workspace), { env: envFor(api.url) });
  assert.equal(result.status, 'completed');
  assert.equal(api.state.chats.length, 1);
  const posts = api.state.requests.filter((request) => request.path === '/v1/chat/completions');
  assert.equal(posts.length, 2);
  assert.equal(posts[0]?.headers['idempotency-key'], posts[1]?.headers['idempotency-key']);
  assert.equal(posts[0]?.body, posts[1]?.body);
});

test('requires-review recovery maps to a recoverable error and durable state', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({
    onChat: () => ({
      status: 503,
      body: { error: { code: 'inference_outcome_unknown', message: 'outcome unknown' } },
      headers: { 'x-request-id': '22222222-2222-4222-8222-222222222222' },
    }),
    onRequestState: (id) => ({
      id,
      status: 'requires_review',
      status_detail: 'manual reconciliation required',
      input_tokens: null,
      output_tokens: null,
      finish_reason: null,
      dispatched_at: null,
      first_token_at: null,
      completed_at: null,
      created_at: new Date().toISOString(),
    }),
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  await assert.rejects(
    () => runCi(testConfig(workspace), { env: envFor(api.url) }),
    (error: unknown) => {
      const failure = error as { exitCode?: number; code?: string; recoveryState?: string };
      assert.equal(failure.exitCode, 11);
      assert.equal(failure.code, 'reconciliation_required');
      assert.ok(failure.recoveryState && existsSync(failure.recoveryState));
      return true;
    },
  );
});

test('malformed model output is reported without inventing findings', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({ completionContent: 'not json at all' });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(testConfig(workspace), { env: envFor(api.url) });
  assert.equal(result.status, 'completed');
  assert.equal(result.document.findings.length, 0);
  assert.ok(result.document.warnings.includes('model_output_not_json_no_findings_inferred'));
  assert.equal(result.document.gate.blocking, false);
});
