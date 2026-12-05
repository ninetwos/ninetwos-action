import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analysisConfigDigest, contentDigestFor, deriveOperationIdentity } from '../src/operation.js';
import { buildEstimate, sumCost, addDecimal, compareDecimal, settledConsumptionReport } from '../src/budget.js';
import { detectUntrustedContext } from '../src/context.js';
import { evaluateGate } from '../src/gate.js';
import {
  isWritePathAllowed,
  normalizeRelativePath,
  resolveWorkspacePath,
  writeWorkspaceFile,
  PathBoundError,
} from '../src/path-safety.js';
import { redactValue } from '../src/redact.js';
import type { Finding } from '../src/types.js';
import { cleanup, makeWorkspace, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

const pricing = {
  currency: 'USD',
  input_per_million_tokens: '1.00',
  output_per_million_tokens: '2.00',
};

function identityFor(config = testConfig(makeWorkspace(), {})) {
  const digest = contentDigestFor([
    { relative: 'src/a.ts', sha256: 'a'.repeat(64), bytes: 10 },
  ]);
  const configDigest = analysisConfigDigest({
    model: config.model,
    maxCompletionTokens: config.maxCompletionTokens ?? 100,
    stop: config.stop,
    suggestions: config.suggestions,
  });
  return deriveOperationIdentity(config, digest, configDigest);
}

test('operation identity is deterministic across retries/reruns and ignores run attempt', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  try {
    const first = testConfig(workspace, { runAttempt: '1' });
    const second = testConfig(workspace, { runAttempt: '2' });
    const a = identityFor(first);
    const b = identityFor(second);
    assert.equal(a.operation_id, b.operation_id);
    assert.equal(a.idempotency_key, b.idempotency_key);
    assert.match(a.idempotency_key, /^[!-~]+$/);
    assert.ok(a.idempotency_key.length <= 200);
  } finally {
    cleanup(workspace);
  }
});

test('changed content, model, analysis config, and explicit nonce produce new identities', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  try {
    const base = testConfig(workspace, { maxCompletionTokens: 100 });
    const baseIdentity = identityFor(base);
    const changedContent = deriveOperationIdentity(
      base,
      contentDigestFor([{ relative: 'src/a.ts', sha256: 'b'.repeat(64), bytes: 11 }]),
      analysisConfigDigest({
        model: base.model,
        maxCompletionTokens: 100,
        stop: [],
        suggestions: false,
      }),
    );
    assert.notEqual(baseIdentity.idempotency_key, changedContent.idempotency_key);

    const changedConfig = testConfig(workspace, { maxCompletionTokens: 100, suggestions: true });
    assert.notEqual(baseIdentity.idempotency_key, identityFor(changedConfig).idempotency_key);

    const changedModel = testConfig(workspace, { maxCompletionTokens: 100, model: 'other-model' });
    assert.notEqual(baseIdentity.idempotency_key, identityFor(changedModel).idempotency_key);

    const nonce = testConfig(workspace, { maxCompletionTokens: 100, nonce: 'new-operation-1' });
    assert.notEqual(baseIdentity.idempotency_key, identityFor(nonce).idempotency_key);
  } finally {
    cleanup(workspace);
  }
});

test('estimated maximum cost is explicitly non-authoritative and exact decimal arithmetic is used', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  try {
    const config = testConfig(workspace, {
      maxCompletionTokens: 100,
      estimatedInputTokens: 1_000,
      clientMaxEstimatedCost: '0.001',
    });
    const estimate = buildEstimate(config, pricing, 1_000);
    assert.equal(sumCost(pricing, 1_000, 100), '0.0012');
    assert.equal(estimate.amount, '0.0012');
    assert.equal(estimate.authoritative, false);
    assert.equal(estimate.hard_limit, false);
    assert.equal(estimate.client_budget.enforced, false);
    assert.equal(estimate.client_budget.would_exceed, true);
    assert.equal(addDecimal('0.1', '0.20'), '0.3');
    assert.equal(compareDecimal('1.00', '1'), 0);
  } finally {
    cleanup(workspace);
  }
});

test('settled consumption uses the public metering input/output fields', () => {
  const record = {
    usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
    price: { currency: 'USD', input_per_million_tokens: '$1.25', output_per_million_tokens: '$2.85' },
    outcome: 'completed',
  } as never;
  const report = settledConsumptionReport(record, 'USD');
  assert.equal(report.usage?.input_tokens, 12);
  assert.equal(report.usage?.output_tokens, 7);
  assert.equal(report.usage?.total_tokens, 19);
  assert.equal(report.derived_cost?.amount, '0.00003495');
});

test('documented dollar-prefixed pricing strings are accepted exactly', () => {
  const dollarPricing = {
    currency: 'USD',
    input_per_million_tokens: '$1.25',
    output_per_million_tokens: '$2.85',
  };
  assert.equal(sumCost(dollarPricing, 1_000, 100), '0.001535');
  assert.equal(compareDecimal('$1.25', '1.25'), 0);
});

test('untrusted PR/fork/Dependabot detection works without treating ordinary pushes as untrusted', () => {
  const forkEvent = {
    pull_request: {
      head: { repo: { full_name: 'attacker/fork', fork: true } },
      base: { repo: { full_name: 'acme/widgets' } },
      user: { login: 'attacker' },
    },
  };
  const fork = detectUntrustedContext(
    { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REPOSITORY: 'acme/widgets' },
    forkEvent,
  );
  assert.equal(fork.untrusted, true);
  assert.equal(fork.fork, true);
  assert.ok(fork.reasons.includes('fork'));

  const dependabot = detectUntrustedContext(
    { GITHUB_EVENT_NAME: 'push', GITHUB_ACTOR: 'dependabot[bot]' },
    {},
  );
  assert.equal(dependabot.untrusted, true);
  assert.equal(dependabot.dependabot, true);

  const push = detectUntrustedContext({ GITHUB_EVENT_NAME: 'push' }, {});
  assert.equal(push.untrusted, false);
});

function qualifiedFinding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: 'finding-1',
    severity: 'high',
    title: 'Issue',
    message: 'Evidence-backed issue',
    file: 'src/a.ts',
    start_line: 1,
    end_line: 1,
    evidence: 'evidence',
    remediation: 'fix',
    confidence: 'high',
    qualified: true,
    fixes: [],
    ...overrides,
  };
}

test('advisory is the default and an explicitly qualified gate is required to block', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  try {
    const advisory = testConfig(workspace, { maxCompletionTokens: 100 });
    const advisoryResult = evaluateGate(advisory, [qualifiedFinding()], {
      untrusted: false,
      reasons: [],
    });
    assert.equal(advisoryResult.decision, 'advisory');
    assert.equal(advisoryResult.blocking, false);

    const enforced = testConfig(workspace, {
      maxCompletionTokens: 100,
      gate: 'enforce',
      failOn: 'high',
    });
    const enforcedResult = evaluateGate(enforced, [qualifiedFinding()], {
      untrusted: false,
      reasons: [],
    });
    assert.equal(enforcedResult.decision, 'block');
    assert.equal(enforcedResult.blocking, true);

    const unqualified = evaluateGate(enforced, [qualifiedFinding({ qualified: false })], {
      untrusted: false,
      reasons: [],
    });
    assert.equal(unqualified.blocking, false);

    const untrusted = evaluateGate(enforced, [qualifiedFinding()], {
      untrusted: true,
      reasons: ['fork'],
    });
    assert.equal(untrusted.decision, 'skipped');
    assert.equal(untrusted.blocking, false);

    const allowed = testConfig(workspace, {
      maxCompletionTokens: 100,
      gate: 'enforce',
      failOn: 'high',
      allowUntrustedGate: true,
    });
    const allowedResult = evaluateGate(allowed, [qualifiedFinding()], {
      untrusted: true,
      reasons: ['fork'],
    });
    assert.equal(allowedResult.blocking, true);
  } finally {
    cleanup(workspace);
  }
});

test('path bounds reject traversal, symlink escapes, and workflow writes', () => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const outside = mkdtempSync(join(tmpdir(), 'ninetwos-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    assert.throws(() => resolveWorkspacePath(workspace, '../outside'), PathBoundError);
    assert.throws(() => resolveWorkspacePath(workspace, join(outside, 'secret.txt')), PathBoundError);
    symlinkSync(join(outside, 'secret.txt'), join(workspace, 'src', 'escape.ts'));
    assert.throws(
      () => resolveWorkspacePath(workspace, 'src/escape.ts', { mustExist: true }),
      PathBoundError,
    );
    assert.equal(normalizeRelativePath('./src/a.ts'), 'src/a.ts');
    assert.equal(isWritePathAllowed('src/a.ts', ['src']), true);
    assert.equal(isWritePathAllowed('.github/workflows/ci.yml', ['.']), false);
    assert.equal(isWritePathAllowed('.git/config', ['.']), false);
    assert.equal(isWritePathAllowed('src/a.ts', ['test']), false);
  } finally {
    cleanup(workspace);
    cleanup(outside);
  }
});

test('write bounds reject case-variant git/workflow paths and direct state writes', () => {
  const workspace = makeWorkspace({
    '.git/config': 'original-git\n',
    '.github/workflows/ci.yml': 'original-workflow\n',
    'src/a.ts': SAMPLE_FILE,
  });
  try {
    for (const path of [
      '.git/config',
      '.GIT/config',
      '.Git/config',
      '.github/workflows/ci.yml',
      '.GitHub/Workflows/ci.yml',
      '.github/Workflows/ci.yml',
    ]) {
      assert.equal(isWritePathAllowed(path, ['.']), false, path);
      assert.throws(
        () => writeWorkspaceFile(workspace, path, 'overwritten', { allowWritePaths: ['.'] }),
        PathBoundError,
        path,
      );
      // State/output writes do not pass allowWritePaths; the never-writable
      // guarantee must still hold for them.
      assert.throws(() => writeWorkspaceFile(workspace, path, 'overwritten'), PathBoundError, path);
    }
    assert.equal(readFileSync(join(workspace, '.git/config'), 'utf8'), 'original-git\n');
    assert.equal(
      readFileSync(join(workspace, '.github/workflows/ci.yml'), 'utf8'),
      'original-workflow\n',
    );
    writeWorkspaceFile(workspace, 'src/ok.ts', 'ok\n');
    assert.equal(readFileSync(join(workspace, 'src/ok.ts'), 'utf8'), 'ok\n');
  } finally {
    cleanup(workspace);
  }
});

test('redaction preserves undefined optional fields for JSON omission', () => {
  const redacted = redactValue({ keep: 'value', optional: undefined }) as Record<string, unknown>;
  assert.equal(redacted.keep, 'value');
  assert.equal(Object.hasOwn(redacted, 'optional'), true);
  assert.equal(JSON.stringify(redacted), '{"keep":"value"}');
  assert.equal(redactValue(undefined), undefined);
});
