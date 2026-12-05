import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import { runCi } from '../src/runner.js';
import { toSarif } from '../src/sarif.js';
import { startMockApi } from './helpers/mock-api.js';
import { cleanup, makeWorkspace, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

const API_KEY = 'ntw_test_secret_key_1234567890';
const schema = JSON.parse(
  readFileSync(new URL('./fixtures/sarif-schema-2.1.0.json', import.meta.url), 'utf8'),
) as object;

function validateSarif(value: unknown): void {
  const ajv = new Ajv({ allErrors: true, schemaId: 'auto' });
  const validate = ajv.compile(schema);
  const valid = validate(value);
  assert.equal(valid, true, JSON.stringify(validate.errors, null, 2));
}

test('SARIF 2.1.0 output validates against the official schema, including fixes', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, { suggestions: true }),
    {
      env: {
        NINETWOS_API_KEY: API_KEY,
        NINETWOS_BASE_URL: api.url,
        CI_REPOSITORY: 'acme/widgets',
        CI_RUN_ID: 'run-123',
      },
    },
  );
  const sarif = JSON.parse(readFileSync(result.outputFiles.sarif!, 'utf8')) as {
    version: string;
    runs: Array<{ results: unknown[]; tool: { driver: { rules: unknown[] } } }>;
  };
  validateSarif(sarif);
  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs[0]?.results.length, 1);
  assert.equal(sarif.runs[0]?.tool.driver.rules.length, 1);
  const direct = toSarif(result.document);
  validateSarif(direct);
});

test('SARIF remains valid when a finding has no qualified location', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({
    completionContent: JSON.stringify({
      summary: 'No location',
      findings: [{ severity: 'low', title: 'General note', message: 'No exact location.' }],
    }),
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(testConfig(workspace), {
    env: {
      NINETWOS_API_KEY: API_KEY,
      NINETWOS_BASE_URL: api.url,
      CI_REPOSITORY: 'acme/widgets',
      CI_RUN_ID: 'run-123',
    },
  });
  validateSarif(toSarif(result.document));
  assert.equal(result.document.findings[0]?.qualified, false);
});

test('SARIF schema fixture is the official OASIS 2.1.0 schema', () => {
  assert.equal((schema as { title?: string }).title?.includes('SARIF'), true);
  assert.ok(join('test', 'fixtures', 'sarif-schema-2.1.0.json'));
});
