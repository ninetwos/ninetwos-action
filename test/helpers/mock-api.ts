import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ChatCompletion, Model } from '@ninetwos-/sdk';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
}

export interface MockApiOptions {
  modelId?: string;
  pricing?: { currency: string; input_per_million_tokens: string; output_per_million_tokens: string };
  recommendedOutputTokens?: number | null;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string | null;
  completionContent?: string | (() => string);
  onChat?: (input: {
    body: Record<string, unknown>;
    headers: IncomingMessage['headers'];
    state: MockApiState;
  }) => { status: number; body: unknown; headers?: Record<string, string> } | undefined;
  onRequestState?: (id: string, state: MockApiState) => Record<string, unknown> | undefined;
}

export interface MockApiState {
  requests: RecordedRequest[];
  chats: Array<{ key: string; body: string; requestId: string }>;
  operations: Map<string, { body: string; completion: ChatCompletion }>;
  usageRecords: Array<Record<string, unknown>>;
}

export interface MockApi {
  url: string;
  state: MockApiState;
  close: () => Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

export async function startMockApi(options: MockApiOptions = {}): Promise<MockApi> {
  const modelId = options.modelId ?? 'zuv-test';
  const pricing = options.pricing ?? {
    currency: 'USD',
    input_per_million_tokens: '1.00',
    output_per_million_tokens: '2.00',
  };
  const model = {
    id: modelId,
    object: 'model',
    owned_by: 'ninetwos-test',
    pricing,
    capabilities: {
      version: '1',
      limits: {
        context_window: { profile: 100_000, serving: 90_000, effective: 90_000 },
        max_output_tokens: {
          profile: options.recommendedOutputTokens === undefined ? 7_777 : options.recommendedOutputTokens,
          serving: options.recommendedOutputTokens === undefined ? 6_666 : options.recommendedOutputTokens,
          effective: options.recommendedOutputTokens === undefined ? 6_666 : options.recommendedOutputTokens,
          recommended:
            options.recommendedOutputTokens === undefined ? 6_666 : options.recommendedOutputTokens,
        },
      },
      features: {
        streaming: true,
        cancellation: true,
        execution_lookup: true,
        tool_calls: false,
        reasoning_effort: null,
      },
      ...(options.reasoningEfforts !== undefined
        ? { reasoning_efforts: options.reasoningEfforts }
        : {}),
    },
    ...(options.reasoningEfforts !== undefined
      ? { reasoning_efforts: options.reasoningEfforts }
      : {}),
    ...(options.defaultReasoningEffort !== undefined
      ? { default_reasoning_effort: options.defaultReasoningEffort }
      : {}),
  } as Model;
  const state: MockApiState = {
    requests: [],
    chats: [],
    operations: new Map(),
    usageRecords: [],
  };
  let chatCounter = 0;

  const server = createServer(async (request, response) => {
    const body = request.method === 'POST' ? await readBody(request) : '';
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    state.requests.push({
      method: request.method ?? 'GET',
      path: url.pathname,
      headers: request.headers,
      body,
    });

    if (request.method === 'GET' && url.pathname === '/v1/models') {
      json(response, 200, { object: 'list', data: [model] });
      return;
    }
    if (request.method === 'GET' && url.pathname.startsWith('/v1/requests/')) {
      const id = decodeURIComponent(url.pathname.slice('/v1/requests/'.length));
      const custom = options.onRequestState?.(id, state);
      if (custom) {
        json(response, 200, custom);
        return;
      }
      json(response, 200, {
        id,
        status: 'completed',
        status_detail: 'completed',
        input_tokens: 12,
        output_tokens: 7,
        finish_reason: 'stop',
        dispatched_at: new Date().toISOString(),
        first_token_at: new Date().toISOString(),
        completed_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      });
      return;
    }
    if (request.method === 'GET' && url.pathname === '/v1/usage') {
      const records = state.usageRecords;
      const summary = {
        requests: records.length,
        input_tokens: records.reduce((sum, record) => sum + Number((record.usage as { input_tokens?: number })?.input_tokens ?? 0), 0),
        output_tokens: records.reduce((sum, record) => sum + Number((record.usage as { output_tokens?: number })?.output_tokens ?? 0), 0),
        measured: records.length,
        errors: 0,
        completed: records.length,
        cancelled: 0,
        infrastructure_failures: 0,
      };
      json(response, 200, { object: 'list', summary, data: records });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/v1/chat/completions') {
      const parsed = JSON.parse(body || '{}') as Record<string, unknown>;
      const key = String(request.headers['idempotency-key'] ?? '');
      const existing = state.operations.get(key);
      if (existing) {
        if (existing.body !== body) {
          json(
            response,
            409,
            { error: { code: 'idempotency_conflict', message: 'same key with different payload' } },
            { 'x-request-id': existing.completion.id },
          );
          return;
        }
        json(response, 200, existing.completion, { 'x-request-id': existing.completion.id });
        return;
      }
      const custom = options.onChat?.({ body: parsed, headers: request.headers, state });
      if (custom) {
        json(response, custom.status, custom.body, custom.headers);
        return;
      }
      chatCounter += 1;
      const requestId = `00000000-0000-4000-8000-${String(chatCounter).padStart(12, '0')}`;
      const content =
        typeof options.completionContent === 'function'
          ? options.completionContent()
          : options.completionContent ??
            JSON.stringify({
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
                },
              ],
            });
      const completion: ChatCompletion = {
        id: requestId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: String(parsed.model ?? modelId),
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      };
      state.operations.set(key, { body, completion });
      state.chats.push({ key, body, requestId });
      state.usageRecords.push({
        id: `meter-${requestId}`,
        execution_id: requestId,
        model: { id: modelId, name: 'Zuv Test' },
        usage: { input_tokens: 12, output_tokens: 7, total_tokens: 19 },
        finish_reason: 'stop',
        outcome: 'completed',
        price: pricing,
        evidence: {
          digest: 'digest',
          model_revision: 'model-rev',
          tokenizer_revision: 'tokenizer-rev',
          price_revision: 'price-rev',
        },
        created_at: new Date().toISOString(),
      });
      json(response, 200, completion, { 'x-request-id': requestId });
      return;
    }
    json(response, 404, { error: { code: 'not_found', message: 'not found' } });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    state,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}
