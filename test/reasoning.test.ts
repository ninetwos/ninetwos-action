import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig, normalizeReasoningEffort } from '../src/config.js';
import { resolveReasoningEffort } from '../src/reasoning.js';
import { runCi } from '../src/runner.js';
import { startMockApi } from './helpers/mock-api.js';
import { cleanup, makeWorkspace, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

const API_KEY = 'ntw_test_action_reasoning';

function envFor(url: string): NodeJS.ProcessEnv {
  return {
    NINETWOS_API_KEY: API_KEY,
    NINETWOS_BASE_URL: url,
    CI_REPOSITORY: 'acme/widgets',
    CI_WORKFLOW: 'ci.yml',
    CI_RUN_ID: 'run-123',
    CI_JOB_ID: 'security',
  };
}

test('reasoning effort config accepts arbitrary model-defined identifiers, not a fixed union', () => {
  assert.equal(normalizeReasoningEffort(' none '), 'none');
  assert.equal(normalizeReasoningEffort('minimal'), 'minimal');
  assert.equal(normalizeReasoningEffort('xhigh'), 'xhigh');
  assert.equal(normalizeReasoningEffort('max'), 'max');
  assert.equal(normalizeReasoningEffort('future-tier'), 'future-tier');
  assert.equal(normalizeReasoningEffort(undefined), undefined);
  assert.throws(() => normalizeReasoningEffort('bad effort'), /model-defined identifier/);
  assert.throws(() => normalizeReasoningEffort(' '), /must not be empty/);

  const workspace = makeWorkspace();
  try {
    const base = {
      workspace,
      repository: 'acme/widgets',
      workflow: 'ci.yml',
      runId: 'run-123',
      job: 'security',
      model: 'zuv-test',
    };
    assert.equal(normalizeConfig(base, {}, workspace).reasoningEffort, undefined);
    assert.equal(
      normalizeConfig({ ...base, reasoningEffort: 'future-tier' }, {}, workspace).reasoningEffort,
      'future-tier',
    );
  } finally {
    cleanup(workspace);
  }
});

test('discovery helper accepts model-specific sets and never invents a fallback', () => {
  const future = {
    id: 'future-vendor-model-7',
    reasoning_efforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'future-tier'],
  };
  for (const effort of future.reasoning_efforts) {
    assert.equal(resolveReasoningEffort(future, effort), effort);
  }
  assert.throws(
    () => resolveReasoningEffort({ id: 'unknown' }, 'medium'),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'reasoning_capability_unavailable');
      return true;
    },
  );
  assert.throws(
    () => resolveReasoningEffort({ id: 'limited', reasoning_efforts: ['low', 'high'] }, 'medium'),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'unsupported_reasoning_effort');
      return true;
    },
  );
});

test('runner sends an arbitrary discovered reasoning effort for an arbitrary model id', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({
    modelId: 'future-vendor-model-7',
    reasoningEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'future-tier'],
    defaultReasoningEffort: 'medium',
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, {
      model: 'future-vendor-model-7',
      maxCompletionTokens: 100,
      reasoningEffort: 'future-tier',
    }),
    { env: envFor(api.url) },
  );
  assert.equal(result.status, 'completed');
  const chat = api.state.chats[0];
  assert.ok(chat);
  const body = JSON.parse(chat.body) as Record<string, unknown>;
  assert.equal(body.model, 'future-vendor-model-7');
  assert.equal(body.reasoning_effort, 'future-tier');
});

test('runner rejects a discovered-unsupported effort before dispatch', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({ modelId: 'limited-model', reasoningEfforts: ['low', 'high'] });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  await assert.rejects(
    runCi(
      testConfig(workspace, {
        model: 'limited-model',
        maxCompletionTokens: 100,
        reasoningEffort: 'medium',
      }),
      { env: envFor(api.url) },
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'unsupported_reasoning_effort');
      return true;
    },
  );
  assert.equal(api.state.chats.length, 0);
});

test('missing reasoning metadata fails explicitly when an effort was requested', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({ modelId: 'silent-model' });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  await assert.rejects(
    runCi(
      testConfig(workspace, {
        model: 'silent-model',
        maxCompletionTokens: 100,
        reasoningEffort: 'low',
      }),
      { env: envFor(api.url) },
    ),
    (error: unknown) => {
      assert.equal((error as { code?: string }).code, 'reasoning_capability_unavailable');
      return true;
    },
  );
  assert.equal(api.state.chats.length, 0);
});

test('explicit config survives unavailable discovery without a fabricated capability', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({ modelId: 'other-model' });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, {
      model: 'unlisted-model',
      maxCompletionTokens: 100,
      reasoningEffort: 'future-tier',
    }),
    { env: envFor(api.url) },
  );
  assert.equal(result.status, 'completed');
  const chat = api.state.chats[0];
  assert.ok(chat);
  assert.equal((JSON.parse(chat.body) as Record<string, unknown>).reasoning_effort, 'future-tier');
  assert.ok(
    result.document.warnings.some((warning) => warning.startsWith('reasoning_effort_unverified:')),
  );
});

test('no reasoning effort and no discovery do not create a universal default', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({ modelId: 'plain-model' });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, { model: 'plain-model', maxCompletionTokens: 100 }),
    { env: envFor(api.url) },
  );
  assert.equal(result.status, 'completed');
  const chat = api.state.chats[0];
  assert.ok(chat);
  assert.equal('reasoning_effort' in (JSON.parse(chat.body) as Record<string, unknown>), false);
});
test('reasoning effort is part of the deterministic operation identity', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({
    modelId: 'future-vendor-model-7',
    reasoningEfforts: ['low', 'future-tier'],
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const env = envFor(api.url);
  const config = testConfig(workspace, {
    model: 'future-vendor-model-7',
    maxCompletionTokens: 100,
    reasoningEffort: 'future-tier',
  });
  const first = await runCi(config, { env });
  const second = await runCi(config, { env });
  assert.equal(first.document.operation.operation_id, second.document.operation.operation_id);
  assert.equal(api.state.chats.length, 1);

  const different = await runCi(
    testConfig(workspace, {
      model: 'future-vendor-model-7',
      maxCompletionTokens: 100,
      reasoningEffort: 'low',
    }),
    { env },
  );
  assert.notEqual(first.document.operation.operation_id, different.document.operation.operation_id);
});
