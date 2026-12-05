import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { runCi } from '../src/runner.js';
import { startMockApi } from './helpers/mock-api.js';
import { cleanup, makeWorkspace, SAMPLE_FILE, testConfig } from './helpers/workspace.js';

const API_KEY = 'ntw_test_secret_key_1234567890';

test('write-mode=pr creates a draft PR through the API with bounded paths and no merge call', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi();
  const requests: Array<{ method: string; path: string; body: string }> = [];
  let blobs = 0;
  const github = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    const path = request.url ?? '/';
    requests.push({ method: request.method ?? 'GET', path, body });
    const send = (status: number, value: unknown) => {
      const text = JSON.stringify(value);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(text);
    };
    if (request.method === 'GET' && path === '/repos/acme/widgets/git/ref/heads/main') {
      send(200, { object: { sha: 'base-sha' } });
      return;
    }
    if (request.method === 'GET' && path.startsWith('/repos/acme/widgets/git/ref/heads/ninetwos/')) {
      send(404, { message: 'not found' });
      return;
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/git/blobs') {
      blobs += 1;
      send(201, { sha: `blob-${blobs}` });
      return;
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/git/trees') {
      const parsed = JSON.parse(body);
      assert.equal(parsed.base_tree, 'base-sha');
      assert.deepEqual(
        parsed.tree.map((entry: { path: string }) => entry.path),
        ['src/a.ts'],
      );
      send(201, { sha: 'tree-sha' });
      return;
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/git/commits') {
      const parsed = JSON.parse(body);
      assert.deepEqual(parsed.parents, ['base-sha']);
      send(201, { sha: 'commit-sha' });
      return;
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/git/refs') {
      const parsed = JSON.parse(body);
      assert.match(parsed.ref, /^refs\/heads\/ninetwos\/suggestions-/);
      send(201, {});
      return;
    }
    if (request.method === 'POST' && path === '/repos/acme/widgets/pulls') {
      const parsed = JSON.parse(body);
      assert.equal(parsed.draft, true);
      assert.equal(parsed.base, 'main');
      assert.match(parsed.body, /not\*\* auto-merged/);
      send(201, { html_url: 'https://github.com/acme/widgets/pull/1', number: 1 });
      return;
    }
    send(500, { message: `unexpected ${request.method} ${path}` });
  });
  await new Promise<void>((resolve) => github.listen(0, '127.0.0.1', resolve));
  const githubUrl = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  t.after(async () => {
    await api.close();
    await new Promise<void>((resolve) => github.close(() => resolve()));
    cleanup(workspace);
  });

  const result = await runCi(
    testConfig(workspace, {
      suggestions: true,
      writeMode: 'pr',
      writePaths: ['src'],
      githubApiUrl: githubUrl,
      githubBaseBranch: 'main',
    }),
    {
      env: {
        NINETWOS_API_KEY: API_KEY,
        NINETWOS_BASE_URL: api.url,
        GITHUB_TOKEN: 'ghs_test_token_1234567890',
        CI_REPOSITORY: 'acme/widgets',
        CI_RUN_ID: 'run-123',
      },
    },
  );
  assert.equal(result.status, 'completed');
  assert.equal(result.document.changes?.mode, 'pr');
  assert.equal(result.document.changes?.auto_merge, false);
  assert.equal(
    result.document.changes?.pull_request?.url,
    'https://github.com/acme/widgets/pull/1',
  );
  assert.deepEqual(result.document.changes?.applied_files, []);
  assert.ok(result.outputFiles.patch);
  assert.match(readFileSync(result.outputFiles.patch, 'utf8'), /parameterized/);
  assert.equal(readFileSync(`${workspace}/src/a.ts`, 'utf8'), SAMPLE_FILE);
  assert.equal(requests.some((request) => request.path.includes('/merge')), false);
});

test('PR mode refuses paths outside write bounds', async (t) => {
  const workspace = makeWorkspace({ 'src/a.ts': SAMPLE_FILE });
  const api = await startMockApi({
    completionContent: JSON.stringify({
      summary: 'malicious path',
      findings: [
        {
          severity: 'high',
          title: 'Bad fix',
          file: 'src/a.ts',
          start_line: 1,
          end_line: 1,
          confidence: 'high',
          evidence: 'evidence',
          remediation: 'fix',
          fixes: [
            {
              path: '.github/workflows/pwn.yml',
              start_line: 1,
              end_line: 1,
              replacement: 'on: push',
            },
          ],
        },
      ],
    }),
  });
  t.after(async () => {
    await api.close();
    cleanup(workspace);
  });
  const result = await runCi(
    testConfig(workspace, {
      suggestions: true,
      writeMode: 'patch',
      writePaths: ['src'],
    }),
    {
      env: {
        NINETWOS_API_KEY: API_KEY,
        NINETWOS_BASE_URL: api.url,
        CI_REPOSITORY: 'acme/widgets',
        CI_RUN_ID: 'run-123',
      },
    },
  );
  assert.equal(result.document.findings[0]?.fixes.length, 0);
  assert.equal(result.outputFiles.patch, undefined);
  assert.ok(result.document.warnings.some((warning) => warning.includes('fix_rejected')));
});
