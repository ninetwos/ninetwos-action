import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IdempotencyConflictError,
  NinetwosClient,
  RequestInProgressError,
  ReconciliationRequiredError,
} from '@ninetwos-/sdk';
import { mapError } from '../src/errors.js';
import { normalizeConfig, ConfigError } from '../src/config.js';
import { makeWorkspace, cleanup, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

test('SDK idempotency conflict maps to conflict exit without blind retry', () => {
  const error = new IdempotencyConflictError('same key, different payload', {
    code: 'idempotency_conflict',
    idempotencyKey: 'same-key',
  });
  const mapped = mapError(error);
  assert.equal(mapped.code, 'idempotency_conflict');
  assert.equal(mapped.exitCode, 6);
});

test('SDK operation layer rejects same-key/different-payload locally before network', () => {
  const client = new NinetwosClient({ apiKey: 'ntw_test_key', baseUrl: 'http://127.0.0.1:1' });
  const base = {
    model: 'zuv-test',
    messages: [{ role: 'user' as const, content: 'one' }],
    max_completion_tokens: 10,
  };
  client.chat.completions.operation(base, { idempotencyKey: 'stable-key' });
  assert.throws(
    () =>
      client.chat.completions.operation(
        { ...base, messages: [{ role: 'user', content: 'two' }] },
        { idempotencyKey: 'stable-key' },
      ),
    (error: unknown) => {
      assert.equal(mapError(error).exitCode, 6);
      assert.equal(mapError(error).code, 'idempotency_conflict');
      return true;
    },
  );
});

test('in-progress and reconciliation errors map to recovery exit', () => {
  assert.equal(mapError(new RequestInProgressError('working', { code: 'execution_in_progress' })).exitCode, 11);
  assert.equal(
    mapError(new ReconciliationRequiredError('review', { code: 'reconciliation_required' })).exitCode,
    11,
  );
});

test('qualified gate configuration is explicit and fail-on cannot silently enable enforcement', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  try {
    assert.throws(
      () => testConfig(workspace, { failOn: 'high' }),
      (error: unknown) => error instanceof ConfigError && error.code === 'unqualified_gate',
    );
    assert.throws(
      () => testConfig(workspace, { gate: 'enforce' }),
      (error: unknown) => error instanceof ConfigError && error.code === 'unqualified_gate',
    );
    const config = normalizeConfig(
      {
        workspace,
        repository: 'acme/widgets',
        runId: 'run-1',
        model: 'zuv-test',
        paths: ['src/a.ts'],
        gate: 'advisory',
      },
      {},
      workspace,
    );
    assert.equal(config.gate, 'advisory');
  } finally {
    cleanup(workspace);
  }
});
