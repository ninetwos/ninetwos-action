import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { canonicalize, NinetwosClient } from '@ninetwos-/sdk';
import { runCli } from '@ninetwos-/cli';
import { buildReviewMessages, runCi } from '../src/runner.js';
import { mapError } from '../src/errors.js';
import { startMockApi } from './helpers/mock-api.js';
import { cleanup, makeWorkspace, testConfig } from './helpers/workspace.js';

const API_KEY = 'ntw_test_secret_key_1234567890';

function requiredText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected text message content.');
  return value;
}

test('final SDK structural validation rejects malformed requests before any network call', () => {
  const client = new NinetwosClient({ apiKey: API_KEY, baseUrl: 'http://127.0.0.1:1' });
  assert.throws(
    () =>
      client.chat.completions.operation(
        { model: 'zuv-test', messages: [], max_completion_tokens: 10 },
        { idempotencyKey: 'structural-1' },
      ),
    (error: unknown) => {
      const mapped = mapError(error);
      assert.equal(mapped.code, 'invalid_messages');
      assert.equal(mapped.exitCode, 12);
      return true;
    },
  );
  assert.throws(
    () =>
      client.chat.completions.operation(
        {
          model: 'zuv-test',
          messages: [{ role: 'user', content: 'hello' }],
          max_completion_tokens: 10,
          stream: 'yes',
        } as never,
        { idempotencyKey: 'structural-2' },
      ),
    (error: unknown) => {
      const mapped = mapError(error);
      assert.equal(mapped.code, 'invalid_stream');
      assert.equal(mapped.exitCode, 12);
      return true;
    },
  );
});

test('final SDK surfaces a completed JSON streaming replay without a second dispatch', async (t) => {
  const requestId = '33333333-3333-4333-8333-333333333333';
  const api = await startMockApi({
    onChat: () => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': requestId },
      body: {
        id: requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'zuv-test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '{"summary":"replay","findings":[]}' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    }),
  });
  t.after(async () => {
    await api.close();
  });
  const client = new NinetwosClient({ apiKey: API_KEY, baseUrl: api.url });
  const stream = await client.chat.completions.stream(
    {
      model: 'zuv-test',
      messages: [{ role: 'user', content: 'hello' }],
      max_completion_tokens: 10,
      stream: true,
    },
    { idempotencyKey: 'json-replay-key' },
  );
  assert.equal(stream.replayed, true);
  assert.equal(stream.replay?.transport, 'json');
  assert.equal(stream.replay?.idempotencyKey, 'json-replay-key');
  const completion = await stream.finalCompletion();
  assert.equal(completion.id, requestId);
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(events.some((event) => event.type === 'completion'), true);
  assert.equal(
    api.state.requests.filter((request) => request.path === '/v1/chat/completions').length,
    1,
  );
});

test('review prompts are split to satisfy the final SDK 32768-character structural limit', async (t) => {
  const text = 'a'.repeat(70_000);
  const content = {
    files: [
      {
        absolute: '/tmp/a.ts',
        relative: 'src/a.ts',
        text,
        bytes: Buffer.byteLength(text),
        sha256: 'a'.repeat(64),
      },
    ],
    totalBytes: Buffer.byteLength(text),
    contentDigest: 'b'.repeat(64),
  };
  const messages = buildReviewMessages(content, false);
  assert.equal(messages.length, 4);
  assert.ok(messages.every((message) => requiredText(message.content).length <= 32_768));
  const payload = canonicalize(
    content.files.map((file) => ({
      path: file.relative,
      sha256: file.sha256,
      content: file.text,
    })),
  );
  const chunks = messages.slice(1).map((message) => requiredText(message.content).replace(/^NINETWOS_CHUNK \d+\/\d+\n/, ''));
  assert.equal(chunks.join(''), payload);

  const workspace = makeWorkspace({ 'src/a.ts': text });
  const api = await startMockApi();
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
  assert.equal(result.status, 'completed');
  const body = JSON.parse(api.state.chats[0]?.body ?? '{}') as {
    messages: Array<{ content: string }>;
  };
  assert.ok(body.messages.length > 1);
  assert.ok(body.messages.every((message) => message.content.length <= 32_768));
});

test('qualified CLI surfaces JSON completed replay metadata without a second dispatch', async (t) => {
  const requestId = '44444444-4444-4444-8444-444444444444';
  const api = await startMockApi({
    onChat: () => ({
      status: 200,
      headers: { 'content-type': 'application/json', 'x-request-id': requestId },
      body: {
        id: requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'zuv-test',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'stored replay text' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
    }),
  });
  t.after(async () => {
    await api.close();
  });
  let stdout = '';
  let stderr = '';
  const io = {
    stdin: Object.assign(Readable.from([]), { isTTY: true }),
    stdout: { write: (chunk: string) => { stdout += chunk; return true; } },
    stderr: { write: (chunk: string) => { stderr += chunk; return true; } },
    env: {
      NINETWOS_API_KEY: API_KEY,
      NINETWOS_BASE_URL: api.url,
      NINETWOS_DISABLE_KEYCHAIN: '1',
    },
    cwd: process.cwd(),
    secrets: [],
  };
  const exitCode = await runCli(
    [
      'completion',
      '--model',
      'zuv-test',
      '--max-completion-tokens',
      '10',
      '--stream',
      '--json',
      'hello',
    ],
    io,
  );
  assert.equal(exitCode, 0, stderr);
  const document = JSON.parse(stdout) as {
    id: string;
    replay?: { transport?: string; idempotencyKey?: string };
  };
  assert.equal(document.id, requestId);
  assert.equal(document.replay?.transport, 'json');
  assert.equal(typeof document.replay?.idempotencyKey, 'string');
  assert.equal(
    api.state.requests.filter((request) => request.path === '/v1/chat/completions').length,
    1,
  );
});
